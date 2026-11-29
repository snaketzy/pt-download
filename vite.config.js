import { defineConfig } from 'vite';

// 前端开发服务器（127.0.0.1:5178）：托管 public/ 下的静态页（/discover），
// 并把 /api 反向代理到后端 Fastify（127.0.0.1:6178），页面内相对路径 fetch 无需改动。
export default defineConfig({
  root: 'public',
  server: {
    host: '127.0.0.1',
    port: 5178,
    strictPort: true,
    proxy: {
      '/api': { target: 'http://127.0.0.1:6178' },
    },
  },
});
