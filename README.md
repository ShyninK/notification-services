# SILADAN Notification Service

Microservice standalone untuk menangani notifikasi WhatsApp menggunakan Baileys untuk sistem tiket SILADAN.

## 🚀 Fitur

- ✅ Koneksi WhatsApp via Baileys (QR Code authentication)
- 📨 Kirim notifikasi WhatsApp otomatis saat tiket baru dibuat
- 👤 Kirim notifikasi saat tiket ditugaskan ke teknisi
- 📊 Realtime listener menggunakan Supabase Realtime
- 💾 Simpan riwayat notifikasi ke database
- 🔄 Auto-reconnect WhatsApp jika terputus
- 🌐 REST API untuk manajemen notifikasi

## 📋 Prerequisites

- Node.js v18 atau lebih tinggi
- Akun Supabase dengan database sudah setup
- Nomor WhatsApp untuk koneksi service

## 🛠️ Installation

1. **Install dependencies:**
```bash
npm install
```

2. **Setup environment variables:**
```bash
cp .env.example .env
```

Edit file `.env` dan isi dengan credentials Supabase Anda:
```env
SUPABASE_URL=https://your-project.supabase.co
SUPABASE_KEY=your-anon-key
PORT=3001
LOG_LEVEL=silent
```

3. **Jalankan service:**
```bash
# Development mode with auto-reload
npm run dev

# Production mode
npm start
```

## 📱 WhatsApp Setup

1. Jalankan service
2. Buka endpoint `/whatsapp/qr` atau lihat terminal untuk QR code
3. Scan QR code dengan WhatsApp di HP Anda
4. Service akan otomatis connect dan siap mengirim notifikasi

## 🔌 API Endpoints

### WhatsApp Management

- `POST /whatsapp/connect` - Trigger koneksi WhatsApp manual
- `GET /whatsapp/qr` - Dapatkan QR code untuk authentication
- `GET /whatsapp/status` - Cek status koneksi WhatsApp
- `POST /whatsapp/logout` - Logout dari WhatsApp
- `POST /whatsapp/test` - Test kirim pesan WhatsApp

### Notification Management

- `GET /notifications/users/:userId` - Dapatkan semua notifikasi user
- `GET /notifications/users/:userId/type/:type` - Notifikasi berdasarkan tipe
- `GET /notifications/users/:userId/unread` - Jumlah notifikasi belum dibaca
- `GET /notifications/:notificationId` - Detail notifikasi
- `GET /notifications/tickets/:ticketId` - Notifikasi berdasarkan tiket
- `PUT /notifications/:notificationId/read` - Tandai notifikasi sudah dibaca
- `PUT /notifications/users/:userId/read-all` - Tandai semua sudah dibaca
- `DELETE /notifications/:notificationId` - Hapus notifikasi
- `POST /tickets/:ticketId/test-notification` - Test notifikasi manual untuk tiket

### System

- `GET /` - Info service
- `GET /health` - Health check

## 📊 Database Schema

Service ini membutuhkan tabel berikut di Supabase:

### notifications
```sql
CREATE TABLE notifications (
  id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
  user_id UUID REFERENCES users(id),
  title TEXT NOT NULL,
  message TEXT NOT NULL,
  type VARCHAR(50) DEFAULT 'info',
  related_ticket_id UUID REFERENCES tickets(id),
  is_read BOOLEAN DEFAULT FALSE,
  read_at TIMESTAMP,
  phone_number VARCHAR(20),
  wa_message_id TEXT,
  wa_sent_at TIMESTAMP,
  created_at TIMESTAMP DEFAULT NOW()
);
```

### tickets
```sql
CREATE TABLE tickets (
  id UUID PRIMARY KEY,
  ticket_number VARCHAR(50) UNIQUE,
  title TEXT,
  description TEXT,
  type VARCHAR(50),
  category VARCHAR(100),
  priority VARCHAR(20),
  status VARCHAR(50),
  reporter_id UUID REFERENCES users(id),
  reporter_name VARCHAR(255),
  reporter_phone VARCHAR(20),
  assigned_to UUID REFERENCES users(id),
  assigned_at TIMESTAMP,
  incident_location TEXT,
  created_at TIMESTAMP DEFAULT NOW()
);
```

### users
```sql
CREATE TABLE users (
  id UUID PRIMARY KEY,
  username VARCHAR(255),
  full_name VARCHAR(255),
  email VARCHAR(255),
  phone VARCHAR(20),
  role VARCHAR(50),
  is_active BOOLEAN DEFAULT TRUE
);
```

## 🔄 Realtime Listeners

Service ini menggunakan Supabase Realtime untuk mendengarkan perubahan:

1. **New Tickets Listener**: Otomatis kirim notifikasi saat INSERT di tabel `tickets`
2. **Assignment Listener**: Otomatis kirim notifikasi saat UPDATE `assigned_to` di tabel `tickets`

## 📝 Cara Kerja

1. **Tiket Baru Dibuat**:
   - Realtime listener mendeteksi INSERT di tabel tickets
   - Service mengambil data reporter (phone, name)
   - Jika reporter_phone kosong, fallback ke users table
   - Kirim WhatsApp message ke reporter
   - Simpan notifikasi ke database

2. **Tiket Ditugaskan**:
   - Realtime listener mendeteksi UPDATE assigned_to
   - Kirim notifikasi ke reporter (tiket sudah ditangani)
   - Kirim notifikasi ke teknisi (dapat tugas baru)
   - Simpan kedua notifikasi ke database

## 🐛 Troubleshooting

### WhatsApp tidak connect
- Pastikan QR code ter-scan dengan benar
- Hapus folder `auth_info_baileys` dan scan ulang
- Pastikan nomor WhatsApp tidak sedang login di device lain

### Notifikasi tidak terkirim
- Cek WhatsApp connection status via `/whatsapp/status`
- Pastikan nomor telepon valid (format: 628xxx atau 08xxx)
- Cek log error di console

### Realtime listener tidak aktif
- Pastikan Supabase Realtime sudah diaktifkan di dashboard
- Cek SUPABASE_KEY memiliki akses yang cukup
- Cek connection status di console log

## 🔐 Security

- Pastikan `.env` tidak di-commit ke Git
- Gunakan SUPABASE_KEY dengan minimal privilege yang diperlukan
- Untuk production, tambahkan authentication middleware
- Rate limiting untuk API endpoints

## 📦 Deployment

### Docker
```dockerfile
FROM node:18-alpine
WORKDIR /app
COPY package*.json ./
RUN npm install --production
COPY . .
EXPOSE 3001
CMD ["npm", "start"]
```

### Cloud Run / Railway / Heroku
- Set environment variables di platform
- Pastikan PORT environment variable tersedia
- Folder `auth_info_baileys` akan dibuat otomatis

## 📄 License

ISC

## 🤝 Contributing

Silakan buat issue atau pull request untuk improvement.
