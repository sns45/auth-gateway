import { Hono } from 'hono';
import { z } from 'zod';
import { CloudflareEnv } from '@/types/auth';
import { Variables } from '@/types/context';
import { EnvironmentSchema } from '@/utils/validation';
import { APIErrorCodes } from '@/types/api';

// Middleware
import { createEnhancedCORSMiddleware } from '@/middleware/cors';
import { createRateLimitMiddleware } from '@/middleware/rate-limit';
import { createSecurityStack } from '@/middleware/security';
import { resolveAuthConfig } from '@/config/auth';
import { createLoggingStack } from '@/middleware/logging';
import { environmentDetectionMiddleware } from '@/middleware/environment';
import { createDiagnosticsMiddleware } from '@/observability/diagnostics';
import { describeError } from '@/observability/redact';

// Routes
import { authRoutes } from '@/routes/auth';
import { healthRoutes } from '@/routes/health';
import { BROWSER_CLIENT_JS } from '@/client/browser-client';
import { DEMO_PAGE_HTML } from '@/client/demo-page';

/**
 * Hono Authentication Gateway Application
 */
const app = new Hono<{ Bindings: CloudflareEnv; Variables: Variables }>();

/**
 * Privacy safe request diagnostics (first, so its timing and line cover the
 * whole request, including anything a later middleware refuses)
 */
app.use('*', createDiagnosticsMiddleware());

/**
 * Environment detection middleware
 */
app.use('*', environmentDetectionMiddleware);

/**
 * Environment validation middleware
 */
app.use('*', async (c, next) => {
  try {
    // Only log on first request or if there are issues
    if (!globalThis.envLogged) {
      console.log('Environment check: All required variables present');
      globalThis.envLogged = true;
    }
    
    // Validate environment variables and add the runtime bindings
    const validatedEnv = {
      ...EnvironmentSchema.parse(c.env),
      AUTH_STORE: c.env.AUTH_STORE, // KV namespace from the Cloudflare runtime
      AUTH_DB: c.env.AUTH_DB        // D1 session database from the Cloudflare runtime
    };
    
    // Store validated environment for use in other middleware
    c.set('validatedEnv', validatedEnv);
    c.set('authConfig', resolveAuthConfig(validatedEnv));
    
    await next();
  } catch (error) {
    console.error('Environment validation failed:', error);
    if (error instanceof z.ZodError) {
      console.error('Validation errors:', error.errors);
    }
    return c.json({
      success: false,
      error: {
        message: 'Server configuration error',
        code: APIErrorCodes.INTERNAL_ERROR,
        details: 'Invalid environment configuration',
      }
    }, 500);
  }
});

/**
 * Apply the same security middleware stack in every environment
 */
// Registered individually so Hono's own composer runs them. A hand rolled
// chain cannot work here: these middlewares `await next()` without returning
// its result, which is fine under Hono because it tracks the response on the
// context, but means a composed-by-hand chain silently drops the Response a
// blocking middleware returns. That turned every CSRF and request-size
// rejection into an unfinalised context, and the global handler reported it as
// a 500, so a blocked attack was indistinguishable from a server fault.
for (const middleware of createSecurityStack()) {
  app.use('*', middleware);
}

/**
 * Apply logging middleware
 */
// Apply each logging middleware separately to ensure proper context handling
const loggingStack = createLoggingStack();
loggingStack.forEach(middleware => {
  app.use('*', middleware);
});

/**
 * Apply CORS middleware
 */
app.use('*', createEnhancedCORSMiddleware());

/**
 * Apply rate limiting (except for health checks)
 */
// Scoped to '/api/auth/*', the only API surface this worker routes. Each rate
// limit check costs two KV writes and runs before the router, so any wider
// mount bills those writes to requests that are about to 404. Unrouted traffic
// is almost entirely vulnerability scanning: '*' let /.env and /@fs/... probes
// exhaust the free tier's 1,000 daily KV writes (Aug 2026), and '/api/*' let
// web app kit probes such as /api/user/ismustmobile and /api/getWebSiteConfig
// do the same (Dec 2026). The limiter fails open, so an exhausted quota turns
// brute force protection off until the daily reset rather than refusing logins.
const rateLimit = createRateLimitMiddleware({
  // Session probes are read-only, fired on every page view by frontends,
  // and each rate limit check costs KV reads/writes; exempt them.
  skipPaths: ['/health', '/metrics', '/api/auth/get-session', '/api/auth/administrator-session', '/auth/get-session'],
});
app.use('/api/auth/*', rateLimit);

/**
 * Mount route handlers
 */

// Root endpoint (must be before proxy routes)
app.get('/', (c) => {
  return c.json({
    name: 'Hono Authentication Gateway',
    version: '1.0.0',
    environment: c.env.NODE_ENV,
    timestamp: new Date().toISOString(),
    // The gateway serves no websocket. Sessions are read over plain HTTP from
    // get-session, which is what every client polls.
    endpoints: {
      health: '/health',
      auth: '/auth',
      api: '/api/*',
      docs: '/docs',
    },
    documentation: 'https://auth.example.com/docs',
    openapi: '/docs/openapi.yaml',
  });
});

// Test OAuth page (development only)
app.get('/test-oauth.html', async (c) => {
  const env = c.get('environment');
  if (env.isProduction) {
    return c.notFound();
  }
  
  // In a real deployment, this would be served from a CDN or static host
  // For local testing, we'll return a simple redirect message
  return c.html(`
    <!DOCTYPE html>
    <html>
    <head>
      <title>OAuth Test</title>
      <meta http-equiv="refresh" content="0; url=/docs">
    </head>
    <body>
      <p>Redirecting to API documentation...</p>
      <p>For OAuth testing, please use the interactive API documentation at <a href="/docs">/docs</a></p>
    </body>
    </html>
  `);
});

// Test endpoint to verify middleware is working
app.get('/test', (c) => {
  return c.json({
    success: true,
    requestId: c.get('requestId'),
    hasLogger: !!c.get('logger'),
    environment: c.get('environment'),
  });
});

// Health check routes (no authentication required)
app.route('/health', healthRoutes);

// Better Auth owns everything under /api/auth, including its own generated
// OpenAPI reference at /api/auth/reference. Mounted only here: Better Auth
// matches on its full basePath, so a second mount at /auth would not resolve.
// Drop in browser client. Onboarding a new site is a script tag plus a
// subscribe call; the sync mechanics live in the gateway, not in each client.
app.get('/client.js', () => {
  return new Response(BROWSER_CLIENT_JS, {
    headers: {
      'content-type': 'application/javascript; charset=utf-8',
      'cache-control': 'public, max-age=300',
      'access-control-allow-origin': '*',
    },
  });
});

// Live integration example. Also the only way to start an OAuth flow by hand:
// Better Auth keeps the state in a browser cookie as well as in the database,
// so a sign in URL minted outside a browser always fails state_mismatch.
app.get('/demo', () => {
  return new Response(DEMO_PAGE_HTML, {
    headers: {
      'content-type': 'text/html; charset=utf-8',
      'cache-control': 'no-store',
      'x-robots-tag': 'noindex',
    },
  });
});

app.route('/api/auth', authRoutes);

/**
 * Catch-all for undefined routes
 */
app.notFound((c) => {
  return c.json({
    success: false,
    error: {
      message: 'Endpoint not found',
      code: APIErrorCodes.RESOURCE_NOT_FOUND,
      details: `The requested endpoint ${c.req.method} ${c.req.path} does not exist`,
    }
  }, 404);
});

/**
 * Global error handler
 */
app.onError((error, c) => {
  const logger = c.get('logger');
  const requestId = c.get('requestId') || 'unknown';
  
  console.error(`[ERROR] ${requestId}:`, JSON.stringify(describeError(error)));
  
  if (logger) {
    logger.error('Unhandled application error', {
      error: {
        name: error.name,
        message: error.message,
        stack: error.stack,
      },
      requestId,
      path: c.req.path,
      method: c.req.method,
    });
  }

  return c.json({
    success: false,
    error: {
      message: 'Internal server error',
      code: APIErrorCodes.INTERNAL_ERROR,
      request_id: requestId,
    }
  }, 500);
});

/**
 * Application startup logging
 */
declare global {
  var startTime: number | undefined;
  var envLogged: boolean | undefined;
}

if (typeof globalThis.startTime === 'undefined') {
  globalThis.startTime = Date.now();
  console.log(`[STARTUP] Hono Auth Gateway starting at ${new Date().toISOString()}`);
}

export default app;

/**
 * Export for Cloudflare Workers
 */
export { app };

/**
 * Export types for external use
 */
export type { CloudflareEnv } from '@/types/auth';
export type { ApiResponse, HealthCheckResponse } from '@/types/api';

/**
 * Export the Better Auth factory for tests and for embedding the gateway
 */
export { createAuth } from '@/auth';

/**
 * Development server support (for local development)
 */
// @ts-expect-error - module.hot is available in development environment for HMR
if (typeof module !== 'undefined' && module.hot) {
  // @ts-expect-error - module.hot types not available in production build
  module.hot.accept();
}

/**
 * Handle process signals for graceful shutdown (Node.js environments)
 */
if (typeof process !== 'undefined') {
  const gracefulShutdown = () => {
    console.log('[SHUTDOWN] Gracefully shutting down...');
    // Perform cleanup here if needed
    process.exit(0);
  };

  process.on('SIGTERM', gracefulShutdown);
  process.on('SIGINT', gracefulShutdown);
}
