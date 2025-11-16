// Discounts Service - Microservice for discount code management
import express from 'express';
import { Pool } from 'pg';
import Redis from 'ioredis';
import cors from 'cors';
import helmet from 'helmet';
import compression from 'compression';
import rateLimit from 'express-rate-limit';

const app = express();
const PORT = process.env.PORT || 3005;

// Database connection
const db = new Pool({
  connectionString: process.env.DATABASE_URL || 'postgres://postgres:postgres123@postgres.platform-services.svc.cluster.local:5432/saas_platform',
  max: 20,
  idleTimeoutMillis: 30000,
  connectionTimeoutMillis: 2000,
});

// Redis connection
const redis = new Redis(process.env.REDIS_URL || 'redis://redis.platform-services.svc.cluster.local:6379', {
  retryStrategy: (times) => Math.min(times * 50, 2000),
});

// Middleware
app.use(helmet());
app.use(compression());
app.use(cors());
app.use(express.json());

// Rate limiting
const limiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 200,
});
app.use('/api/', limiter);

// Health check
app.get('/health', async (req, res) => {
  try {
    await db.query('SELECT 1');
    await redis.ping();
    
    res.json({ 
      status: 'healthy', 
      service: 'discounts-service',
      timestamp: new Date().toISOString(),
      uptime: process.uptime(),
      connections: {
        database: 'connected',
        redis: 'connected'
      }
    });
  } catch (error) {
    res.status(503).json({ 
      status: 'unhealthy', 
      service: 'discounts-service',
      error: error.message 
    });
  }
});

// ==================== DISCOUNTS API ====================

// GET /api/discounts - List discount codes
app.get('/api/discounts', async (req, res) => {
  try {
    const { tenant_id, status, limit = 50, offset = 0 } = req.query;
    
    if (!tenant_id) {
      return res.status(400).json({ error: 'tenant_id is required' });
    }

    const cacheKey = `discounts:${tenant_id}:${status || 'all'}:${limit}:${offset}`;
    const cached = await redis.get(cacheKey);
    if (cached) {
      return res.json(JSON.parse(cached));
    }

    let query = 'SELECT * FROM discounts WHERE tenant_id = $1';
    const params = [tenant_id];

    if (status) {
      query += ' AND status = $2';
      params.push(status);
    }

    query += ' ORDER BY created_at DESC LIMIT $' + (params.length + 1) + ' OFFSET $' + (params.length + 2);
    params.push(parseInt(limit), parseInt(offset));

    const result = await db.query(query, params);
    const countResult = await db.query(
      'SELECT COUNT(*) FROM discounts WHERE tenant_id = $1' + (status ? ' AND status = $2' : ''),
      status ? [tenant_id, status] : [tenant_id]
    );

    const response = {
      discounts: result.rows,
      total: parseInt(countResult.rows[0].count),
      limit: parseInt(limit),
      offset: parseInt(offset)
    };

    await redis.setex(cacheKey, 60, JSON.stringify(response));
    res.json(response);
  } catch (error) {
    console.error('Error fetching discounts:', error);
    res.status(500).json({ error: 'Failed to fetch discounts' });
  }
});

// GET /api/discounts/validate/:code - Validate discount code
app.get('/api/discounts/validate/:code', async (req, res) => {
  try {
    const { code } = req.params;
    const { tenant_id } = req.query;
    
    if (!tenant_id) {
      return res.status(400).json({ error: 'tenant_id is required' });
    }

    const cacheKey = `discount:validate:${code}:${tenant_id}`;
    const cached = await redis.get(cacheKey);
    if (cached) {
      return res.json(JSON.parse(cached));
    }

    const result = await db.query(
      `SELECT * FROM discounts 
       WHERE tenant_id = $1 
       AND code = $2 
       AND status = 'active'
       AND (expires_at IS NULL OR expires_at > CURRENT_TIMESTAMP)`,
      [tenant_id, code.toUpperCase()]
    );

    if (result.rows.length === 0) {
      return res.status(404).json({ 
        valid: false, 
        error: 'Discount code not found or expired' 
      });
    }

    const discount = result.rows[0];

    // Check usage limit
    if (discount.usage_limit && discount.times_used >= discount.usage_limit) {
      return res.json({ 
        valid: false, 
        error: 'Discount code usage limit reached' 
      });
    }

    const response = {
      valid: true,
      discount: {
        id: discount.id,
        code: discount.code,
        type: discount.type,
        value: discount.value,
        minimum_purchase: discount.minimum_purchase
      }
    };

    await redis.setex(cacheKey, 300, JSON.stringify(response));
    res.json(response);
  } catch (error) {
    console.error('Error validating discount:', error);
    res.status(500).json({ error: 'Failed to validate discount' });
  }
});

// POST /api/discounts - Create discount code
app.post('/api/discounts', async (req, res) => {
  try {
    const { 
      tenant_id, 
      code, 
      type, 
      value, 
      minimum_purchase = 0,
      usage_limit,
      expires_at,
      description 
    } = req.body;
    
    if (!tenant_id || !code || !type || !value) {
      return res.status(400).json({ error: 'Missing required fields' });
    }

    if (!['percentage', 'fixed'].includes(type)) {
      return res.status(400).json({ error: 'Type must be percentage or fixed' });
    }

    // Check if code exists
    const existing = await db.query(
      'SELECT id FROM discounts WHERE tenant_id = $1 AND code = $2',
      [tenant_id, code.toUpperCase()]
    );

    if (existing.rows.length > 0) {
      return res.status(409).json({ error: 'Discount code already exists' });
    }

    const result = await db.query(
      `INSERT INTO discounts (
        tenant_id, code, type, value, minimum_purchase, 
        usage_limit, expires_at, description, status, 
        times_used, created_at, updated_at
      ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)
      RETURNING *`,
      [
        tenant_id, 
        code.toUpperCase(), 
        type, 
        value, 
        minimum_purchase,
        usage_limit,
        expires_at,
        description,
        'active',
        0
      ]
    );

    await redis.del(`discounts:${tenant_id}:*`);
    res.status(201).json(result.rows[0]);
  } catch (error) {
    console.error('Error creating discount:', error);
    res.status(500).json({ error: 'Failed to create discount' });
  }
});

// PUT /api/discounts/:id - Update discount
app.put('/api/discounts/:id', async (req, res) => {
  try {
    const { id } = req.params;
    const { tenant_id, status, usage_limit, expires_at } = req.body;
    
    if (!tenant_id) {
      return res.status(400).json({ error: 'tenant_id is required' });
    }

    const updates = [];
    const params = [];
    let paramCount = 0;

    if (status) {
      paramCount++;
      updates.push(`status = $${paramCount}`);
      params.push(status);
    }
    if (usage_limit !== undefined) {
      paramCount++;
      updates.push(`usage_limit = $${paramCount}`);
      params.push(usage_limit);
    }
    if (expires_at !== undefined) {
      paramCount++;
      updates.push(`expires_at = $${paramCount}`);
      params.push(expires_at);
    }

    if (updates.length === 0) {
      return res.status(400).json({ error: 'No fields to update' });
    }

    updates.push(`updated_at = CURRENT_TIMESTAMP`);
    params.push(id, tenant_id);

    const result = await db.query(
      `UPDATE discounts SET ${updates.join(', ')} 
       WHERE id = $${paramCount + 1} AND tenant_id = $${paramCount + 2}
       RETURNING *`,
      params
    );

    if (result.rows.length === 0) {
      return res.status(404).json({ error: 'Discount not found' });
    }

    await redis.del(`discount:validate:${result.rows[0].code}:${tenant_id}`);
    await redis.del(`discounts:${tenant_id}:*`);
    res.json(result.rows[0]);
  } catch (error) {
    console.error('Error updating discount:', error);
    res.status(500).json({ error: 'Failed to update discount' });
  }
});

// POST /api/discounts/:id/use - Track discount usage
app.post('/api/discounts/:id/use', async (req, res) => {
  try {
    const { id } = req.params;
    const { tenant_id } = req.body;
    
    if (!tenant_id) {
      return res.status(400).json({ error: 'tenant_id is required' });
    }

    const result = await db.query(
      `UPDATE discounts 
       SET times_used = times_used + 1, updated_at = CURRENT_TIMESTAMP
       WHERE id = $1 AND tenant_id = $2
       RETURNING *`,
      [id, tenant_id]
    );

    if (result.rows.length === 0) {
      return res.status(404).json({ error: 'Discount not found' });
    }

    await redis.del(`discount:validate:${result.rows[0].code}:${tenant_id}`);
    await redis.del(`discounts:${tenant_id}:*`);
    res.json(result.rows[0]);
  } catch (error) {
    console.error('Error tracking discount usage:', error);
    res.status(500).json({ error: 'Failed to track discount usage' });
  }
});

// DELETE /api/discounts/:id - Delete discount
app.delete('/api/discounts/:id', async (req, res) => {
  try {
    const { id } = req.params;
    const { tenant_id } = req.query;
    
    if (!tenant_id) {
      return res.status(400).json({ error: 'tenant_id is required' });
    }

    const result = await db.query(
      'DELETE FROM discounts WHERE id = $1 AND tenant_id = $2 RETURNING code',
      [id, tenant_id]
    );

    if (result.rows.length === 0) {
      return res.status(404).json({ error: 'Discount not found' });
    }

    await redis.del(`discount:validate:${result.rows[0].code}:${tenant_id}`);
    await redis.del(`discounts:${tenant_id}:*`);
    res.json({ success: true, message: 'Discount deleted' });
  } catch (error) {
    console.error('Error deleting discount:', error);
    res.status(500).json({ error: 'Failed to delete discount' });
  }
});

// Start server
app.listen(PORT, () => {
  console.log(`🎟️ Discounts Service running on port ${PORT}`);
  console.log(`🔗 Health check: http://localhost:${PORT}/health`);
});

process.on('SIGTERM', async () => {
  await db.end();
  await redis.quit();
  process.exit(0);
});
