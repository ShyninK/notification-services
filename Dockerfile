FROM node:20-alpine

# Set working directory
WORKDIR /app

# Copy package files
COPY package*.json ./

# Install dependencies
RUN npm ci --only=production

# Copy application files
COPY . .

# Create auth directory
RUN mkdir -p auth_info_baileys && chmod 777 auth_info_baileys

# Cloud Run menggunakan PORT environment variable
ENV PORT=8080

# Expose port
EXPOSE 8080

# Start application
CMD ["node", "app.js"]
