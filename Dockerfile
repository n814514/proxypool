FROM node:20-alpine

WORKDIR /usr/src/app

ENV NODE_ENV=production

# 安装生产依赖（优先使用 lockfile，确保构建稳定快速）
COPY package*.json ./
RUN npm ci --omit=dev || npm install --omit=dev

# 复制应用源码
COPY . .

# Railway 会通过 PORT 环境变量动态分配端口
EXPOSE 3000

HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
  CMD node -e "const p=process.env.PORT||3000;fetch('http://127.0.0.1:'+p+'/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

CMD ["npm", "start"]
