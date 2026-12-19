import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import vintedSyncHandler from './api/vinted-sync.js';
import archivePhotoHandler from './api/archive-photo.js';

function mountApiRoute(server: any, route: string, apiHandler: any) {
  server.middlewares.use(route, async (req: any, res: any) => {
    const url = new URL(req.url || '', `http://${req.headers.host}`);
    req.query = Object.fromEntries(url.searchParams.entries());

    res.status = function(code: number) {
      this.statusCode = code;
      return this;
    };
    res.json = function(data: any) {
      this.setHeader('Content-Type', 'application/json');
      this.end(JSON.stringify(data));
      return this;
    };

    try {
      await apiHandler(req, res);
    } catch (e: any) {
      res.statusCode = 500;
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({ error: e?.message || String(e) }));
    }
  });
}

export default defineConfig({
  plugins: [
    react(),
    {
      name: 'kozha-dev-api',
      configureServer(server) {
        mountApiRoute(server, '/api/vinted-sync', vintedSyncHandler);
        mountApiRoute(server, '/api/archive-photo', archivePhotoHandler);
      }
    }
  ],
  server: {
    port: 3000,
    open: true
  }
});
