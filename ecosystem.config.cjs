module.exports = {
  apps: [
    {
      name: 'neeko',
      script: 'index.js',
      cwd: '/root/neeko',
      node_args: '--env-file=.env',
      autorestart: true,
      watch: false,
      max_memory_restart: '950M',
      kill_timeout: 5000,
      restart_delay: 4000,
      env: {
        NODE_ENV: 'production'
      }
    }
  ]
};
