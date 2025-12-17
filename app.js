import express from "express";
import { createClient } from '@supabase/supabase-js';
import makeWASocket, {
  DisconnectReason,
  useMultiFileAuthState,
  fetchLatestBaileysVersion,
} from "@whiskeysockets/baileys";
import { Boom } from "@hapi/boom";
import pino from "pino";
import qrcode from "qrcode-terminal";
import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";
import cors from "cors";
import dotenv from "dotenv";

// Load environment variables
dotenv.config();

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

// ============================
// 1. SUPABASE CONFIGURATION
// ============================
const supabaseUrl = process.env.SUPABASE_URL;
const supabaseKey = process.env.SUPABASE_KEY;

if (!supabaseUrl || !supabaseKey) {
  throw new Error('SUPABASE_URL and SUPABASE_KEY must be defined in .env file');
}

const supabase = createClient(supabaseUrl, supabaseKey);

// ============================
// 2. BAILEYS (WHATSAPP) CONFIGURATION
// ============================
const authDir = path.join(__dirname, "auth_info_baileys");
if (!fs.existsSync(authDir)) {
  fs.mkdirSync(authDir, { recursive: true });
}

let sock = null;
let qrDinamic = null;

const logger = pino({
  level: process.env.LOG_LEVEL || "silent",
});

const connectToWhatsApp = async () => {
  const { state, saveCreds } = await useMultiFileAuthState(authDir);
  const { version, isLatest } = await fetchLatestBaileysVersion();
  console.log(`using WA v${version.join(".")}, isLatest: ${isLatest}`);

  sock = makeWASocket({
    version,
    logger,
    printQRInTerminal: false,
    auth: state,
    defaultQueryTimeoutMs: undefined,
    syncFullHistory: false,
    connectTimeoutMs: 60000,
  });

  sock.ev.on("connection.update", async (update) => {
    const { connection, lastDisconnect, qr } = update;

    if (qr) {
      qrDinamic = qr;
      console.log("\n📱 QR Code generated! Scan sekarang:");
      qrcode.generate(qr, { small: true });
    }

    if (connection === "open") {
      console.log("✅ WhatsApp connected successfully!");
      qrDinamic = null;
    }

    if (connection === "close") {
      const shouldReconnect =
        (lastDisconnect?.error instanceof Boom)
          ? lastDisconnect.error.output.statusCode !== DisconnectReason.loggedOut
          : true;

      console.log(
        "⚠️ Connection closed due to:",
        lastDisconnect?.error?.message || "Unknown reason"
      );

      if (shouldReconnect) {
        console.log("🔄 Reconnecting in 3 seconds...");
        setTimeout(() => connectToWhatsApp(), 3000);
      } else {
        console.log("❌ Logged out. Please delete auth folder and restart to scan QR again.");
        sock = null;
      }
    }
  });

  sock.ev.on("creds.update", saveCreds);

  sock.ev.on("messages.upsert", async ({ messages, type }) => {
    if (type !== "notify") return;
    const msg = messages[0];
    if (!msg.message) return;
  });

  return sock;
};

const getWASocket = () => sock;
const getQR = () => qrDinamic;
const isConnected = () => {
  return sock?.user ? true : false;
};

const sendWhatsAppMessage = async (to, message) => {
  try {
    if (!sock || !sock.user) {
      throw new Error("WhatsApp not connected. Please scan QR code first.");
    }

    let formattedNumber = to.replace(/[^0-9]/g, '');
    if (formattedNumber.startsWith('0')) {
      formattedNumber = '62' + formattedNumber.substring(1);
    } else if (!formattedNumber.startsWith('62')) {
      formattedNumber = '62' + formattedNumber;
    }
    
    const jid = formattedNumber + '@s.whatsapp.net';
    const result = await sock.sendMessage(jid, { text: message });

    return { success: true, messageId: result.key.id, to: jid };
  } catch (error) {
    console.error("❌ [Baileys] Error sending message:", error.message);
    throw error;
  }
};

const logoutWhatsApp = async () => {
  try {
    if (sock) {
      await sock.logout();
      if (fs.existsSync(authDir)) {
        fs.rmSync(authDir, { recursive: true, force: true });
      }
      sock = null;
      qrDinamic = null;
    }
  } catch (error) {
    console.error("❌ Error logging out:", error);
    throw error;
  }
};

// ============================
// 3. DATABASE HELPERS
// ============================

const getUserById = async (userId) => {
  const { data, error } = await supabase
    .from("users")
    .select("id, username, email, phone, full_name")
    .eq("id", userId)
    .single();

  if (error) {
    console.error("Error fetching user:", error.message);
    return null;
  }
  return data;
};

// [UPDATED] Ambil data lengkap helpdesk (phone & username)
const getHelpdeskUsers = async () => {
  const { data, error } = await supabase
    .from("users")
    .select("id, phone, full_name, username") 
    .in("role", ["helpdesk"]); 

  if (error) {
    console.error("Error fetching helpdesk users:", error.message);
    return [];
  }
  return data; 
};

const createNotification = async (notificationData) => { /* ... existing code ... */ }; // (Opsional, jika dipakai)
const getNotificationsByUserId = async (userId, limit = 50) => {
  const { data } = await supabase
    .from("notifications")
    .select(`*, tickets:related_ticket_id (id, ticket_number, title, status)`)
    .eq("user_id", userId)
    .order("created_at", { ascending: false })
    .limit(limit);
  return data;
};

const getUnreadCount = async (userId) => {
  const { count } = await supabase
    .from("notifications")
    .select("*", { count: "exact", head: true })
    .eq("user_id", userId)
    .eq("is_read", false);
  return count;
};

const markAllAsRead = async (userId) => {
  const { data } = await supabase
    .from("notifications")
    .update({ is_read: true, read_at: new Date().toISOString() })
    .eq("user_id", userId)
    .eq("is_read", false)
    .select();
  return data;
};

const deleteNotification = async (notificationId) => {
  await supabase.from("notifications").delete().eq("id", notificationId);
  return true;
};

// ============================
// TAMBAHAN: DATABASE IDEMPOTENCY CHECKER
// ============================
const hasRecentNotification = async (ticketId, userId, titleKeyword) => {
  // Cek apakah ada notifikasi serupa dalam 2 menit terakhir
  const twoMinutesAgo = new Date(Date.now() - 2 * 60 * 1000).toISOString();
  
  const { data, error } = await supabase
    .from("notifications")
    .select("id")
    .eq("related_ticket_id", ticketId)
    .eq("user_id", userId)
    .ilike("title", `%${titleKeyword}%`) // Mencocokkan sebagian judul
    .gt("created_at", twoMinutesAgo) // Hanya cek yg baru dibuat
    .limit(1);

  if (error) {
    console.error("❌ Error checking recent notif:", error.message);
    return false; // Jika error, anggap belum ada (fail-safe)
  }

  // Jika data.length > 0, berarti SUDAH ADA notifikasi (Duplikat)
  return data.length > 0;
};

// ============================
// 4. BUSINESS LOGIC
// ============================

// --- Helper Template ---
const getFormattedMessage = async (templateCode, dataVariables) => {
  try {
    const { data: template, error } = await supabase
      .from('notification_templates')
      .select('*')
      .eq('code', templateCode)
      .eq('is_active', true)
      .single();

    if (error || !template) {
      console.warn(`⚠️ Template not found for code: ${templateCode}`);
      return null;
    }

    let message = template.message_template;
    let title = template.title_template;

    Object.keys(dataVariables).forEach(key => {
      const regex = new RegExp(`{{${key}}}`, 'g');
      const value = dataVariables[key] !== undefined && dataVariables[key] !== null ? dataVariables[key] : '-';
      message = message.replace(regex, value);
      if (title) title = title.replace(regex, value);
    });

    return { title, message };
  } catch (err) {
    console.error("❌ Error formatting template:", err.message);
    return null;
  }
};

// --- Helper Save DB Notification ---
const saveAppNotification = async (userId, title, message, type, ticketId) => {
  if (!userId) return;
  try {
    await supabase.from("notifications").insert({
      user_id: parseInt(userId),
      title: title,
      message: message,
      type: type || 'info',
      related_ticket_id: ticketId,
      is_read: false
    });
  } catch (err) {
    console.error("❌ Gagal simpan notifikasi DB:", err.message);
  }
};

// ============================================================
// ANTI-SPAM: HYBRID DEDUPLICATION (Timestamp + Cooldown)
// ============================================================
// Format: { key: { updatedAt: string, processedTime: number } }
const processedEvents = new Map();

/**
 * Cek apakah event sudah diproses. Menggunakan DUA layer pengecekan:
 * 1. updated_at dari database - jika sama, pasti duplikat
 * 2. Cooldown 5 detik - mencegah event rapid-fire dengan timestamp berbeda
 * 
 * @param {number} ticketId - ID tiket
 * @param {string} actionType - Jenis aksi (ASSIGNED, RESOLVED, dll)
 * @param {string} updatedAt - Timestamp updated_at dari database
 * @returns {boolean} - true jika sudah diproses (BLOKIR), false jika boleh proses
 */
const isAlreadyProcessed = (ticketId, actionType, updatedAt) => {
  const key = `${ticketId}_${actionType}`;
  const now = Date.now();
  const COOLDOWN_MS = 5000; // 5 detik cooldown
  
  const lastEvent = processedEvents.get(key);
  
  // CASE 1: Belum pernah diproses
  if (!lastEvent) {
    processedEvents.set(key, { updatedAt, processedTime: now });
    console.log(`✅ [DEDUP] Event ${actionType} tiket ${ticketId} - PERTAMA KALI, diproses.`);
    return false; // Proses
  }
  
  // CASE 2: Timestamp sama = pasti duplikat
  if (lastEvent.updatedAt === updatedAt) {
    console.warn(`🚫 [DEDUP] Event ${actionType} tiket ${ticketId} - DUPLIKAT (same updated_at: ${updatedAt})`);
    return true; // Blokir
  }
  
  // CASE 3: Masih dalam cooldown period
  const timeSinceLast = now - lastEvent.processedTime;
  if (timeSinceLast < COOLDOWN_MS) {
    console.warn(`🚫 [COOLDOWN] Event ${actionType} tiket ${ticketId} - TERLALU CEPAT (${timeSinceLast}ms < ${COOLDOWN_MS}ms)`);
    return true; // Blokir
  }
  
  // CASE 4: Lewat cooldown dan timestamp baru = event baru yang valid
  processedEvents.set(key, { updatedAt, processedTime: now });
  console.log(`✅ [DEDUP] Event ${actionType} tiket ${ticketId} - BARU (passed cooldown, new updated_at: ${updatedAt})`);
  return false; // Proses
};

// Bersihkan cache secara berkala (setiap 1 jam)
setInterval(() => {
  const now = Date.now();
  const ONE_HOUR = 60 * 60 * 1000;
  
  for (const [key, data] of processedEvents.entries()) {
    if (now - data.processedTime > ONE_HOUR) {
      processedEvents.delete(key);
    }
  }
  
  console.log(`🧹 [CLEANUP] Cache dibersihkan. Total events tracked: ${processedEvents.size}`);
}, 3600000); // 1 jam

// ============================================================
// LOGIC: KATEGORI 1 - PELAPOR (REPORTER)
// ============================================================
const notifyReporter = async (ticket, action, extraData = {}) => {
  console.log(`📨 [Reporter] Action: ${action}`);

  // 1. Ambil Data Kontak
  let phone = ticket.reporter_phone;
  let name = ticket.reporter_name || 'Pelapor';
  let userId = ticket.reporter_id;

  // Fallback data user jika di tiket kosong tapi reporter_id ada
  if ((!phone || !userId) && ticket.reporter_id) {
      const user = await getUserById(ticket.reporter_id);
      if (user) {
          if (!phone) phone = user.phone;
          name = user.full_name || name;
          userId = user.id;
      }
  }

  // 2. Pilih Template
  let templateCode = '';
  let notifType = 'info';

  switch (action) {
    case 'CREATED': 
      templateCode = 'REPORTER_TICKET_CREATED'; 
      notifType = 'success';
      break;
    case 'ACCEPTED': 
      templateCode = 'REPORTER_TICKET_ACCEPTED'; 
      break;
    case 'REJECTED': 
      templateCode = 'REPORTER_TICKET_REJECTED'; 
      notifType = 'error';
      break;
    case 'RESOLVED': 
      templateCode = 'REPORTER_TICKET_RESOLVED'; 
      notifType = 'success';
      break;
    default: return;
  }

  // 3. Format Pesan
  const variables = {
    name, 
    ticket_number: ticket.ticket_number, 
    title: ticket.title, 
    reason: extraData.reason || '',
    status: ticket.status
  };

  const content = await getFormattedMessage(templateCode, variables);
  if (!content) return;

  // 4. Kirim WA
  if (phone && isConnected()) {
      let formattedPhone = phone.replace(/[^0-9]/g, '');
      if (formattedPhone.startsWith('08')) formattedPhone = '62' + formattedPhone.substring(1);
      else if (formattedPhone.startsWith('0')) formattedPhone = '62' + formattedPhone.substring(1);
      
      try {
        await sendWhatsAppMessage(formattedPhone, content.message);
        console.log(`✅ [WA] Terkirim ke Pelapor: ${formattedPhone}`);
      } catch (err) {
        console.error(`❌ [WA] Gagal kirim ke Pelapor: ${err.message}`);
      }
  }

  // 5. Simpan ke Tabel Notifications
  if (userId) {
    await saveAppNotification(userId, content.title, content.message, notifType, ticket.id);
  }
};

// ============================================================
// LOGIC: KATEGORI 2 - HELPDESK (UPDATED & FIXED)
// ============================================================
const notifyHelpdesk = async (ticket, action, extraData = {}) => {
  let templateCode = '';
  switch (action) {
    case 'NEW_TICKET': templateCode = 'HELPDESK_NEW_TICKET'; break;
    case 'ASSIGNED_SUCCESS': templateCode = 'HELPDESK_TICKET_ASSIGNED'; break;
    default: return;
  }

  // --- Ambil Username Pelapor ---
  let reporterName = ticket.reporter_name || 'User'; 
  if (ticket.reporter_id) {
      const userReporter = await getUserById(ticket.reporter_id);
      if (userReporter) {
          // Prioritas: username -> full_name -> default
          reporterName = userReporter.username || userReporter.full_name || reporterName;
      }
  }
  // ------------------------------

  const variables = {
    ticket_number: ticket.ticket_number,
    reporter_name: reporterName,
    title: ticket.title,
    tech_name: extraData.tech_name || 'Teknisi'
  };

  const content = await getFormattedMessage(templateCode, variables);
  if (!content) return;

  const admins = await getHelpdeskUsers();
  
  console.log(`📢 [Helpdesk] Memproses notifikasi untuk ${admins.length} admin...`);

  for (const admin of admins) {
    // 1. Simpan Notifikasi ke DB (Website)
    await saveAppNotification(admin.id, content.title, content.message, 'info', ticket.id);

    // 2. Kirim WA ke Helpdesk
    let phone = admin.phone;

    if (phone && isConnected()) {
        let formattedPhone = phone.replace(/[^0-9]/g, '');
        if (formattedPhone.startsWith('08')) formattedPhone = '62' + formattedPhone.substring(1);
        else if (formattedPhone.startsWith('0')) formattedPhone = '62' + formattedPhone.substring(1);

        try {
            await sendWhatsAppMessage(formattedPhone, content.message);
            console.log(`✅ [WA Helpdesk] Terkirim ke ${admin.username || 'Admin'}: ${formattedPhone}`);
            
            // Delay 1 detik untuk menghindari blokir spam WA
            await new Promise(resolve => setTimeout(resolve, 1000));
        } catch (err) {
            console.error(`❌ [WA Helpdesk] Gagal kirim ke ${formattedPhone}: ${err.message}`);
        }
    }
  }
};

// ============================================================
// LOGIC: KATEGORI 3 - TEKNISI
// ============================================================
const notifyTechnician = async (ticket, action, technicianUser) => {
  if (!technicianUser) return;

  // [HYBRID DEDUP] Menggunakan ticket.id + action + tech.id sebagai key unik
  const uniqueKey = `TECH_${ticket.id}_${action}_${technicianUser.id}`;
  const eventTime = ticket.updated_at || new Date().toISOString();
  
  if (isAlreadyProcessed(uniqueKey, action, eventTime)) {
    return; // Sudah terblokir, log sudah ada di isAlreadyProcessed
  }
  
  console.log(`✅ [TECH] Memproses notifikasi ${action} untuk teknisi ${technicianUser.full_name}`);

  let templateCode = '';
  switch (action) {
    case 'NEW_ASSIGNMENT': templateCode = 'TECH_NEW_ASSIGNMENT'; break;
    case 'FINISHED_WORK': templateCode = 'TECH_TICKET_FINISHED'; break;
    default: return;
  }

  const variables = {
    tech_name: technicianUser.full_name || 'Teknisi',
    ticket_number: ticket.ticket_number,
    title: ticket.title,
    location: ticket.incident_location || '-'
  };

  const content = await getFormattedMessage(templateCode, variables);
  if (!content) return;

  // 1. Kirim WA
  if (technicianUser.phone && isConnected()) {
      let phone = technicianUser.phone;
      let formattedPhone = phone.replace(/[^0-9]/g, '');
      if (formattedPhone.startsWith('08')) formattedPhone = '62' + formattedPhone.substring(1);
      else if (formattedPhone.startsWith('0')) formattedPhone = '62' + formattedPhone.substring(1);
       
      try {
        await sendWhatsAppMessage(formattedPhone, content.message);
        console.log(`✅ [WA] Terkirim ke Teknisi: ${formattedPhone}`);
      } catch (err) {
        console.error(`❌ [WA] Gagal kirim ke Teknisi: ${err.message}`);
      }
  }

  // 2. Simpan ke Tabel Notifications
  // Pastikan save notification juga tidak double, karena sudah terfilter di atas
  await saveAppNotification(
    technicianUser.id, 
    content.title, 
    content.message, 
    'warning', 
    ticket.id
  );
};

// ============================
// 5. REALTIME LISTENERS (WITH STATE-BASED DEDUP)
// ============================

const setupTicketListener = () => {
  console.log("🎧 Setting up Realtime listener for NEW TICKETS (INSERT)...");
  
  supabase
    .channel('public:tickets:insert')
    .on('postgres_changes', { event: 'INSERT', schema: 'public', table: 'tickets' }, 
      async (payload) => {
        const ticket = payload.new;
        
        // [DEDUP] Cek berdasarkan created_at (untuk INSERT, gunakan created_at)
        const eventTime = ticket.created_at || new Date().toISOString();
        if (isAlreadyProcessed(ticket.id, 'INSERT_NEW', eventTime)) return;

        console.log('🎫 New Ticket Detected:', ticket.ticket_number);

        // 1. Pelapor: Notif Tiket Terkirim
        await notifyReporter(ticket, 'CREATED');

        // 2. Helpdesk: Notif Tiket Masuk
        await notifyHelpdesk(ticket, 'NEW_TICKET');
      }
    )
    .subscribe();
};

const setupTicketUpdateListener = () => {
  console.log("🎧 Setting up Realtime listener for TICKET UPDATES...");

  supabase
    .channel('public:tickets:update')
    .on('postgres_changes', { event: 'UPDATE', schema: 'public', table: 'tickets' },
      async (payload) => {
        const newData = payload.new;
        const oldData = payload.old;
        const updatedAt = newData.updated_at || new Date().toISOString();

        // === A. SKENARIO ASSIGNMENT (Tiket Ditugaskan) ===
        // Cek: assigned_to berubah dari null/undefined ke nilai
        const wasUnassigned = !oldData.assigned_to || oldData.assigned_to === null;
        const isNowAssigned = newData.assigned_to && newData.assigned_to !== null;
        
        if (wasUnassigned && isNowAssigned) {
           // [HYBRID DEDUP] Timestamp + Cooldown check
           if (isAlreadyProcessed(newData.id, 'ASSIGNED', updatedAt)) return;

           console.log('👤 Ticket Assigned:', newData.ticket_number, '-> Tech ID:', newData.assigned_to);
           const tech = await getUserById(newData.assigned_to);
           
           await notifyReporter(newData, 'ACCEPTED');
           if (tech) await notifyTechnician(newData, 'NEW_ASSIGNMENT', tech);
           if (tech) await notifyHelpdesk(newData, 'ASSIGNED_SUCCESS', { tech_name: tech.full_name });
        }

        // === B. SKENARIO SELESAI (Resolved/Closed) ===
        const wasNotResolved = oldData.status !== 'resolved' && oldData.status !== 'closed';
        const isNowResolved = newData.status === 'resolved' || newData.status === 'closed';
        
        if (wasNotResolved && isNowResolved) {
           // [HYBRID DEDUP] Timestamp + Cooldown check
           if (isAlreadyProcessed(newData.id, 'RESOLVED', updatedAt)) return;

           console.log('✅ Ticket Resolved:', newData.ticket_number);
           await notifyReporter(newData, 'RESOLVED');
           if (newData.assigned_to) {
               const tech = await getUserById(newData.assigned_to);
               if (tech) await notifyTechnician(newData, 'FINISHED_WORK', tech);
           }
        }

        // === C. SKENARIO DITOLAK (Rejected) ===
        if (oldData.status !== 'rejected' && newData.status === 'rejected') {
           // [HYBRID DEDUP] Timestamp + Cooldown check
           if (isAlreadyProcessed(newData.id, 'REJECTED', updatedAt)) return;

           console.log('❌ Ticket Rejected:', newData.ticket_number);
           await notifyReporter(newData, 'REJECTED', { reason: newData.resolution || 'Lihat detail di aplikasi' });
        }
      }
    )
    .subscribe();
};

// ============================
// 6. EXPRESS API ROUTES
// ============================

const app = express();
app.use(cors());
app.use(express.json());
app.use(express.urlencoded({ extended: true }));

// Root route
app.get("/", (req, res) => res.json({ 
  status: true, 
  message: "SILADAN Notification Service",
  whatsappConnected: isConnected(),
}));

// Health check
app.get("/health", (req, res) => res.status(200).json({
  status: "healthy",
  whatsappConnected: isConnected(),
  timestamp: new Date().toISOString()
}));

// WhatsApp Management
app.post("/whatsapp/connect", async (req, res) => {
  try {
    await connectToWhatsApp();
    res.status(200).json({ status: true, message: "Connection initiated" });
  } catch (error) {
    res.status(500).json({ status: false, error: error.message });
  }
});

app.get("/whatsapp/qr", (req, res) => {
  const qr = getQR();
  if (!qr) return res.status(200).json({ status: false, message: isConnected() ? "Connected" : "Wait for QR", connected: isConnected() });
  res.status(200).json({ status: true, qr: qr });
});

app.get("/whatsapp/status", (req, res) => res.status(200).json({ status: true, connected: isConnected() }));

app.post("/whatsapp/logout", async (req, res) => {
  try {
    await logoutWhatsApp();
    res.status(200).json({ status: true, message: "Logged out" });
  } catch (error) {
    res.status(500).json({ status: false, error: error.message });
  }
});

app.post("/whatsapp/test", async (req, res) => {
  try {
    let { phoneNumber, message } = req.body;
    if (!isConnected()) return res.status(400).json({ status: false, message: "WA Not Connected" });
    const result = await sendWhatsAppMessage(phoneNumber, message);
    res.status(200).json({ status: true, data: result });
  } catch (error) {
    res.status(500).json({ status: false, error: error.message });
  }
});

// Notifications API
app.get("/notifications/users/:userId", async (req, res) => {
  try {
    const notifications = await getNotificationsByUserId(req.params.userId, req.query.limit || 50);
    res.status(200).json({ status: true, data: notifications });
  } catch (error) {
    res.status(500).json({ status: false, error: error.message });
  }
});

app.get("/notifications/users/:userId/unread", async (req, res) => {
  try {
    const count = await getUnreadCount(req.params.userId);
    res.status(200).json({ status: true, data: { count } });
  } catch (error) {
    res.status(500).json({ status: false, error: error.message });
  }
});

app.put("/notifications/users/:userId/read-all", async (req, res) => {
  try {
    const data = await markAllAsRead(req.params.userId);
    res.status(200).json({ status: true, data });
  } catch (error) {
    res.status(500).json({ status: false, error: error.message });
  }
});

app.delete("/notifications/:notificationId", async (req, res) => {
  try {
    await deleteNotification(req.params.notificationId);
    res.status(200).json({ status: true, message: "Deleted" });
  } catch (error) {
    res.status(500).json({ status: false, error: error.message });
  }
});

// Manual Trigger Test (Debugging)
app.post("/tickets/:ticketId/test-notification", async (req, res) => {
  try {
    const { ticketId } = req.params;
    const { data: ticket } = await supabase.from('tickets').select('*').eq('id', ticketId).single();
    if (!ticket) return res.status(404).json({ status: false, message: "Not found" });
    
    // Test simulasi created
    await notifyReporter(ticket, 'CREATED');
    await notifyHelpdesk(ticket, 'NEW_TICKET');
    res.status(200).json({ status: true, message: "Test triggered" });
  } catch (error) {
    res.status(500).json({ status: false, error: error.message });
  }
});

// ============================
// 7. START SERVER
// ============================

const port = process.env.PORT || 3001;

app.listen(port, '0.0.0.0', () => {
  console.log(`🚀 Notification Service running on port ${port}`);
  
  // Auto-connect WhatsApp
  connectToWhatsApp().catch((error) => {
    console.error("❌ Failed to connect WhatsApp:", error);
  });

  // Setup realtime listeners
  setupTicketListener();
  setupTicketUpdateListener();
});