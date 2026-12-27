import path from 'node:path';
import cors from 'cors';
import express from 'express';
import { config, hasRealGeminiKey } from './config.js';
import { seedIfEmpty } from './seed.js';
import { apiRouter } from './routes/api.js';
import { handleMcpRequest } from './mcp/server.js';

const app = express();

app.use(cors());
app.use(express.json({ limit: '1mb' }));

// Auto-seed database on startup (idempotent — safe for Render/Railway restarts)
const seedStats = seedIfEmpty(false);

// Health endpoint for deployment monitoring
app.get('/health', (_req, res) => {
  res.json({
    status: 'ok',
    service: 'twiggy-genie',
    restaurants: seedStats.restaurants,
    dishes: seedStats.dishes,
    gemini_configured: hasRealGeminiKey(),
    model: config.geminiModel,
    mcp_endpoint: '/mcp',
    eval_token_endpoint: '/api/eval/token',
  });
});

// Remote Streamable HTTP MCP Server endpoint (authenticated via Bearer token per user)
app.all('/mcp', (req, res) => {
  void handleMcpRequest(req, res);
});

// REST Commerce, Auth, Eval Token & Genie Chat API
app.use('/api', apiRouter);

// Serve the Genie web app frontend
const publicDir = path.resolve(process.cwd(), 'public');
app.use(express.static(publicDir));

app.get('/{*splat}', (req, res) => {
  if (req.path.startsWith('/api/') || req.path === '/mcp') {
    res.status(404).json({ error: 'Not found' });
    return;
  }
  res.sendFile(path.join(publicDir, 'index.html'));
});

app.listen(config.port, () => {
  console.log(`Twiggy Genie running on http://localhost:${config.port}`);
  console.log(`  Dataset:   ${seedStats.restaurants} restaurants, ${seedStats.dishes} dishes (${seedStats.seeded ? 'seeded' : 'already loaded'})`);
  console.log(`  MCP:       http://localhost:${config.port}/mcp`);
  console.log(`  Eval API:  POST http://localhost:${config.port}/api/eval/token`);
  console.log(`  Gemini:    ${hasRealGeminiKey() ? `configured (${config.geminiModel})` : 'NOT SET — paste GEMINI_API_KEY in .env'}`);
});
