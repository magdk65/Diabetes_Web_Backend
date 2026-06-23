import express from 'express';
import cors from 'cors';
import dotenv from 'dotenv';
import authRouter, { users, patientAssignments, notifications } from './auth.js';
import { Router } from 'express';
import PDFDocument from 'pdfkit';
import multer from 'multer';
import { fileURLToPath } from 'url';
import { dirname, join } from 'path';
import fs from 'fs';
import { readData, writeData } from './dataStorage.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

dotenv.config();

const app = express();
const port = process.env.PORT || 4000;

// Create uploads directory if it doesn't exist
const uploadsDir = join(__dirname, '..', 'uploads');
if (!fs.existsSync(uploadsDir)) {
  fs.mkdirSync(uploadsDir, { recursive: true });
}

// Configure multer for file uploads
const storage = multer.diskStorage({
  destination: (req, file, cb) => {
    cb(null, uploadsDir);
  },
  filename: (req, file, cb) => {
    const uniqueSuffix = Date.now() + '-' + Math.round(Math.random() * 1E9);
    cb(null, uniqueSuffix + '-' + file.originalname);
  }
});

const upload = multer({
  storage,
  limits: { fileSize: 10 * 1024 * 1024 }, // 10MB limit
  fileFilter: (req, file, cb) => {
    const allowedTypes = /jpeg|jpg|png|pdf/;
    const extname = allowedTypes.test(file.originalname.toLowerCase());
    const mimetype = allowedTypes.test(file.mimetype);
    if (extname && mimetype) {
      cb(null, true);
    } else {
      cb(new Error('Only PDF, JPG, and PNG files are allowed'));
    }
  }
});

app.use(cors());
app.use(express.json());
// Serve uploaded files statically
app.use('/uploads', express.static(uploadsDir));

app.get('/api/health', (_req, res) => {
  res.json({ status: 'ok', service: 'backend', timestamp: new Date().toISOString() });
});

app.use('/api/auth', authRouter);

// Stub overview routes per role
const overview = Router();
overview.get('/patient/overview', (req, res) => {
  const { patientEmail } = req.query || {};

  // Get patient-specific data
  const logs = patientEmail ? getPatientLogs(patientEmail) : getPatientLogs('default');
  const logbook = patientEmail ? getPatientLogbook(patientEmail) : getPatientLogbook('default');

  // Calculate today's data
  const today = new Date().toISOString().slice(0, 10);
  const todayMeals = logs.meals.filter(m => m.ts.startsWith(today));
  const todayInsulin = logs.insulin.filter(i => i.ts.startsWith(today));
  const todayActivity = logs.activity.filter(a => a.ts.startsWith(today));

  // Calculate average glucose from logbook (last 7 days)
  // Only use data from the last 7 days, ignore older data
  const sevenDaysAgo = new Date();
  sevenDaysAgo.setDate(sevenDaysAgo.getDate() - 7);
  const recentGlucose = logbook.bloodSugar
    .filter(g => {
      const readingDate = new Date(g.ts || g.time);
      return readingDate >= sevenDaysAgo;
    })
    .slice(-72); // last 72 readings (~7 days if 10 readings/day)

  const avgGlucose = recentGlucose.length > 0
    ? Math.round(recentGlucose.reduce((sum, e) => sum + e.value, 0) / recentGlucose.length)
    : 0; // default if no data

  const carbsToday = todayMeals.reduce((sum, m) => sum + (m.carbs || 0), 0);
  const dosesToday = todayInsulin.length;
  const minutesToday = todayActivity.reduce((sum, a) => sum + (a.minutes || 0), 0);

  res.json({
    glucose: { avg: avgGlucose, unit: 'mg/dL', trend: 'stable' },
    insulin: { dosesToday },
    meals: { carbsToday },
    activity: { minutesToday },
  });
});
overview.get('/patient/glucose', (req, res) => {
  const { range = '24h', patientEmail } = req.query || {};

  // Get patient logbook
  const logbook = patientEmail ? getPatientLogbook(patientEmail) : getPatientLogbook('default');
  const allGlucose = logbook.bloodSugar || [];

  // Calculate time range
  const now = Date.now();
  let cutoffTime;
  if (range === '7d') {
    cutoffTime = now - (7 * 24 * 60 * 60 * 1000);
  } else if (range === '30d') {
    cutoffTime = now - (30 * 24 * 60 * 60 * 1000);
  } else { // 24h
    cutoffTime = now - (24 * 60 * 60 * 1000);
  }

  // Filter glucose readings within range and sort by timestamp
  // Also filter out any data older than the range (to prevent old cached data)
  const filteredGlucose = allGlucose
    .filter(g => {
      const readingTime = new Date(g.ts || g.time).getTime();
      // Only include valid dates within the range and not older than the range
      return readingTime >= cutoffTime && !isNaN(readingTime);
    })
    .sort((a, b) => {
      const timeA = new Date(a.ts || a.time).getTime();
      const timeB = new Date(b.ts || b.time).getTime();
      return timeA - timeB;
    })
    .map(g => ({
      ts: g.ts || g.time,
      value: g.value
    }));

  // If we have real data, use it; otherwise return empty array
  if (filteredGlucose.length > 0) {
    res.json({ unit: 'mg/dL', points: filteredGlucose, range });
  } else {
    // Return empty array if no real data exists
    res.json({ unit: 'mg/dL', points: [], range });
  }
});
overview.get('/doctor/overview', (_req, res) => {
  res.json({ patients: 18, alerts: 3, pendingLabs: 5, eA1cAvg: 6.9 });
});
overview.get('/nutritionist/overview', (req, res) => {
  const { professionalEmail } = req.query || {};

  if (professionalEmail) {
    const assignedPatients = getAssignedPatientEmails(professionalEmail);
    const filteredPlans = dietPlans.filter(
      plan => assignedPatients.includes(plan.patientEmail.toLowerCase()) ||
        plan.professionalEmail?.toLowerCase() === professionalEmail.toLowerCase()
    );
    const filteredFeedback = dietFeedback.filter(
      fb => assignedPatients.includes(fb.patientEmail.toLowerCase()) ||
        fb.professionalEmail?.toLowerCase() === professionalEmail.toLowerCase()
    );

    // Calculate average carbs per meal from patient meal logs
    let totalCarbs = 0;
    let mealCount = 0;
    assignedPatients.forEach(patientEmail => {
      const logs = getPatientLogs(patientEmail);
      logs.meals.forEach(meal => {
        totalCarbs += meal.carbs || 0;
        mealCount++;
      });
    });

    const avgCarbsPerMeal = mealCount > 0 ? Math.round(totalCarbs / mealCount) : 0;

    return res.json({
      plansActive: filteredPlans.length,
      feedbackPending: filteredFeedback.length,
      avgCarbsPerMeal,
      patientsCount: assignedPatients.length
    });
  }

  // Fallback: demo data
  res.json({ plansActive: 12, feedbackPending: 4, avgCarbsPerMeal: 58 });
});
overview.get('/coach/overview', (req, res) => {
  const { professionalEmail } = req.query || {};

  if (professionalEmail) {
    const assignedPatients = getAssignedPatientEmails(professionalEmail);
    const filteredPrograms = coachPrograms.filter(
      prog => assignedPatients.includes(prog.patientEmail.toLowerCase()) ||
        prog.professionalEmail?.toLowerCase() === professionalEmail.toLowerCase()
    );

    // Calculate adherence rate and sessions this week
    const today = new Date();
    const weekStart = new Date(today);
    weekStart.setDate(today.getDate() - today.getDay()); // Start of week
    const weekStartStr = weekStart.toISOString().slice(0, 10);

    let totalTargetMinutes = 0;
    let totalActualMinutes = 0;
    let sessionsThisWeek = 0;

    filteredPrograms.forEach(prog => {
      totalTargetMinutes += prog.weeklyTargetMinutes || 150;

      const patientProgress = coachProgress.filter(
        p => p.patientEmail.toLowerCase() === prog.patientEmail.toLowerCase() &&
          p.date >= weekStartStr
      );

      const weeklyMinutes = patientProgress.reduce((sum, p) => sum + (p.minutes || 0), 0);
      totalActualMinutes += weeklyMinutes;
      sessionsThisWeek += patientProgress.length;
    });

    const adherenceRate = totalTargetMinutes > 0
      ? Math.min(1, totalActualMinutes / totalTargetMinutes)
      : 0;

    return res.json({
      programsActive: filteredPrograms.length,
      adherenceRate: Math.round(adherenceRate * 100) / 100,
      sessionsThisWeek,
      totalMinutesThisWeek: totalActualMinutes,
      patientsCount: assignedPatients.length
    });
  }

  // Fallback: demo data
  res.json({ programsActive: 9, adherenceRate: 0.78, sessionsThisWeek: 14 });
});
overview.get('/admin/overview', (req, res) => {
  // Calculate real statistics from actual data
  const totalUsers = users.length;
  const doctors = users.filter(u => u.role === 'doctor').length;
  const nutritionists = users.filter(u => u.role === 'nutritionist').length;
  const coaches = users.filter(u => u.role === 'coach').length;
  const patients = users.filter(u => u.role === 'patient').length;

  // Pending professionals (not profileComplete)
  const pendingProfessionals = users.filter(u =>
    ['doctor', 'nutritionist', 'coach'].includes(u.role) && !u.profileComplete
  ).length;

  // Active assignments
  const activeAssignments = patientAssignments.filter(pa => pa.status === 'accepted').length;

  // Calculate additional stats
  const totalPrescriptions = prescriptions.length;
  const totalLabOrders = labOrders.length;
  const totalDietPlans = dietPlans.length;
  const totalCoachPrograms = coachPrograms.length;

  res.json({
    users: totalUsers,
    doctors,
    nutritionists,
    coaches,
    patients,
    pendingProfessionals,
    activeAssignments,
    totalPrescriptions,
    totalLabOrders,
    totalDietPlans,
    totalCoachPrograms,
    uptime: '99.9%',
    timestamp: new Date().toISOString()
  });
});
app.use('/api', overview);

// ================= Admin: User Management =================
// In-memory admin settings (demo). In production use a DB/config service
const adminSettings = {
  allowRegistration: true,
  maintenanceMode: false,
  auditLogging: false,
  interface: { language: 'ar', theme: 'light' }
};

// In-memory audit logs (demo)
// { id, ts, action, actor: 'admin', details: { ... } }
const auditLogs = [];

function logAdmin(action, details) {
  if (!adminSettings.auditLogging) return;
  auditLogs.push({ id: auditLogs.length + 1, ts: new Date().toISOString(), action, actor: 'admin', details: details || {} });
}

// Get admin settings
app.get('/api/admin/settings', (_req, res) => {
  res.json(adminSettings);
});

// Update admin settings
app.put('/api/admin/settings', (req, res) => {
  const { allowRegistration, maintenanceMode, auditLogging, interface: ui } = req.body || {};
  if (allowRegistration !== undefined) adminSettings.allowRegistration = Boolean(allowRegistration);
  if (maintenanceMode !== undefined) adminSettings.maintenanceMode = Boolean(maintenanceMode);
  if (auditLogging !== undefined) adminSettings.auditLogging = Boolean(auditLogging);
  if (ui && typeof ui === 'object') {
    adminSettings.interface = {
      ...adminSettings.interface,
      language: ui.language || adminSettings.interface.language,
      theme: ui.theme || adminSettings.interface.theme
    };
  }
  logAdmin('update_settings', { adminSettings });
  res.json(adminSettings);
});

// Get audit logs (with optional limit, action filter, and date range)
app.get('/api/admin/audit-logs', (req, res) => {
  const limit = Math.max(1, Math.min(500, Number(req.query.limit) || 100));
  const { action, fromDate, toDate } = req.query || {};

  let filteredLogs = [...auditLogs];

  // Filter by action
  if (action) {
    filteredLogs = filteredLogs.filter(log => log.action === action);
  }

  // Filter by date range
  if (fromDate) {
    const from = new Date(fromDate);
    filteredLogs = filteredLogs.filter(log => new Date(log.ts) >= from);
  }
  if (toDate) {
    const to = new Date(toDate);
    to.setHours(23, 59, 59, 999); // End of day
    filteredLogs = filteredLogs.filter(log => new Date(log.ts) <= to);
  }

  const fromEnd = filteredLogs.slice(-limit).reverse();
  res.json(fromEnd);
});

// Get admin statistics (for dashboard cards)
app.get('/api/admin/stats', (_req, res) => {
  try {
    const totalUsers = (users && Array.isArray(users)) ? users.length : 0;
    const doctors = (users && Array.isArray(users)) ? users.filter(u => u.role === 'doctor').length : 0;
    const nutritionists = (users && Array.isArray(users)) ? users.filter(u => u.role === 'nutritionist').length : 0;
    const coaches = (users && Array.isArray(users)) ? users.filter(u => u.role === 'coach').length : 0;
    const patients = (users && Array.isArray(users)) ? users.filter(u => u.role === 'patient').length : 0;
    const pendingProfessionals = (users && Array.isArray(users)) ? users.filter(u =>
      ['doctor', 'nutritionist', 'coach'].includes(u.role) && !u.profileComplete
    ).length : 0;

    // Additional statistics
    const activeAssignments = (patientAssignments && Array.isArray(patientAssignments)) ? patientAssignments.filter(pa => pa.status === 'accepted').length : 0;
    const totalPrescriptions = (prescriptions && Array.isArray(prescriptions)) ? prescriptions.length : 0;
    const totalLabOrders = (labOrders && Array.isArray(labOrders)) ? labOrders.length : 0;
    const totalDietPlans = (dietPlans && Array.isArray(dietPlans)) ? dietPlans.length : 0;
    const totalCoachPrograms = (coachPrograms && Array.isArray(coachPrograms)) ? coachPrograms.length : 0;

    // Calculate total logs across all patients
    let totalMealLogs = 0;
    let totalInsulinLogs = 0;
    let totalActivityLogs = 0;

    if (patientLogsByEmail && typeof patientLogsByEmail === 'object') {
      const allPatientLogs = Object.values(patientLogsByEmail);
      totalMealLogs = allPatientLogs.reduce((sum, logs) => sum + ((logs && logs.meals && Array.isArray(logs.meals)) ? logs.meals.length : 0), 0);
      totalInsulinLogs = allPatientLogs.reduce((sum, logs) => sum + ((logs && logs.insulin && Array.isArray(logs.insulin)) ? logs.insulin.length : 0), 0);
      totalActivityLogs = allPatientLogs.reduce((sum, logs) => sum + ((logs && logs.activity && Array.isArray(logs.activity)) ? logs.activity.length : 0), 0);
    }

    res.json({
      users: totalUsers,
      doctors,
      nutritionists,
      coaches,
      patients,
      pendingProfessionals,
      activeAssignments,
      totalPrescriptions,
      totalLabOrders,
      totalDietPlans,
      totalCoachPrograms,
      totalMealLogs,
      totalInsulinLogs,
      totalActivityLogs
    });
  } catch (error) {
    console.error('Error in /api/admin/stats:', error);
    // Return default stats on error
    res.json({
      users: 0,
      doctors: 0,
      nutritionists: 0,
      coaches: 0,
      patients: 0,
      pendingProfessionals: 0,
      activeAssignments: 0,
      totalPrescriptions: 0,
      totalLabOrders: 0,
      totalDietPlans: 0,
      totalCoachPrograms: 0,
      totalMealLogs: 0,
      totalInsulinLogs: 0,
      totalActivityLogs: 0
    });
  }
});

// Get all users (with optional search and filter)
app.get('/api/admin/users', (req, res) => {
  const { search, role, disabled } = req.query || {};
  let filteredUsers = users;

  // Filter by role
  if (role && role !== 'all') {
    filteredUsers = filteredUsers.filter(u => u.role === role);
  }

  // Filter by disabled status
  if (disabled !== undefined) {
    const isDisabled = disabled === 'true';
    filteredUsers = filteredUsers.filter(u => (u.disabled || false) === isDisabled);
  }

  // Search by name or email
  if (search) {
    const searchLower = String(search).toLowerCase();
    filteredUsers = filteredUsers.filter(u =>
      u.name?.toLowerCase().includes(searchLower) ||
      u.email?.toLowerCase().includes(searchLower)
    );
  }

  // Return users without passwords
  const usersSafe = filteredUsers.map(u => ({
    email: u.email,
    name: u.name,
    role: u.role,
    profileComplete: u.profileComplete || false,
    disabled: u.disabled || false,
    patientInfo: u.patientInfo,
    professionalInfo: u.professionalInfo,
    createdAt: u.createdAt || u.ts || new Date().toISOString()
  }));
  res.json(usersSafe);
});

// Get user by email
app.get('/api/admin/users/:email', (req, res) => {
  const { email } = req.params;
  const user = users.find(u => u.email.toLowerCase() === email.toLowerCase());
  if (!user) return res.status(404).json({ error: 'User not found' });

  const userSafe = {
    email: user.email,
    name: user.name,
    role: user.role,
    profileComplete: user.profileComplete || false,
    patientInfo: user.patientInfo,
    professionalInfo: user.professionalInfo,
    createdAt: user.createdAt || user.ts || new Date().toISOString()
  };
  res.json(userSafe);
});

// Approve professional (set profileComplete to true)
app.post('/api/admin/users/:email/approve', (req, res) => {
  // Reload users from file to ensure we have the latest data
  users = readData('users');

  const { email } = req.params;
  const user = users.find(u => u.email.toLowerCase() === email.toLowerCase());
  if (!user) return res.status(404).json({ error: 'User not found' });

  if (!['doctor', 'nutritionist', 'coach'].includes(user.role)) {
    return res.status(400).json({ error: 'User is not a professional' });
  }

  user.profileComplete = true;
  writeData('users', users); // Save to file
  logAdmin('approve_professional', { email: user.email, role: user.role });
  res.json({ message: 'Professional approved successfully', user: { email: user.email, role: user.role, profileComplete: true } });
});

// Reject professional (delete user)
app.delete('/api/admin/users/:email', (req, res) => {
  const { email } = req.params;
  const idx = users.findIndex(u => u.email.toLowerCase() === email.toLowerCase());
  if (idx < 0) return res.status(404).json({ error: 'User not found' });

  const removed = users[idx];
  users.splice(idx, 1);
  writeData('users', users); // Save to file
  logAdmin('delete_user', { email: removed?.email, role: removed?.role });
  res.status(204).send();
});

// Get pending professionals
app.get('/api/admin/pending-professionals', (_req, res) => {
  const pending = users.filter(u =>
    ['doctor', 'nutritionist', 'coach'].includes(u.role) && !u.profileComplete
  ).map(u => ({
    email: u.email,
    name: u.name,
    role: u.role,
    professionalInfo: u.professionalInfo,
    createdAt: u.createdAt || u.ts || new Date().toISOString()
  }));
  res.json(pending);
});

// Get all assignments
app.get('/api/admin/assignments', (_req, res) => {
  const assignments = patientAssignments.map(pa => ({
    patientEmail: pa.patientEmail,
    professionalEmail: pa.professionalEmail,
    professionalRole: pa.professionalRole,
    status: pa.status,
    assignedAt: pa.ts
  }));
  res.json(assignments);
});

// Create or replace assignment
app.post('/api/admin/assignments', (req, res) => {
  const { patientEmail, professionalEmail } = req.body || {};
  if (!patientEmail || !professionalEmail) return res.status(400).json({ error: 'Missing fields' });

  const professional = users.find(u => u.email.toLowerCase() === String(professionalEmail).toLowerCase());
  if (!professional || !['doctor', 'nutritionist', 'coach'].includes(professional.role)) {
    return res.status(400).json({ error: 'Invalid professional' });
  }
  const patient = users.find(u => u.email.toLowerCase() === String(patientEmail).toLowerCase() && u.role === 'patient');
  if (!patient) return res.status(404).json({ error: 'Patient not found' });

  // Remove existing assignment for same patient and role
  const idx = patientAssignments.findIndex(pa => pa.patientEmail.toLowerCase() === patientEmail.toLowerCase() && pa.professionalRole === professional.role);
  if (idx >= 0) patientAssignments.splice(idx, 1);

  // Add new assignment
  const assignment = { patientEmail, professionalEmail, professionalRole: professional.role, ts: new Date().toISOString(), status: 'accepted' };
  patientAssignments.push(assignment);
  logAdmin('create_assignment', assignment);
  res.status(201).json(assignment);
});

// Delete assignment
app.delete('/api/admin/assignments', (req, res) => {
  const { patientEmail, professionalEmail } = req.body || {};
  if (!patientEmail || !professionalEmail) return res.status(400).json({ error: 'Missing fields' });
  const idx = patientAssignments.findIndex(pa => pa.patientEmail.toLowerCase() === String(patientEmail).toLowerCase() && pa.professionalEmail.toLowerCase() === String(professionalEmail).toLowerCase());
  if (idx < 0) return res.status(404).json({ error: 'Assignment not found' });
  const removed = patientAssignments.splice(idx, 1)[0];
  logAdmin('delete_assignment', removed);
  res.status(204).send();
});

// Update user
app.put('/api/admin/users/:email', (req, res) => {
  const { email } = req.params;
  const user = users.find(u => u.email.toLowerCase() === email.toLowerCase());
  if (!user) return res.status(404).json({ error: 'User not found' });

  const { name, profileComplete, patientInfo, professionalInfo, disabled } = req.body || {};

  if (name !== undefined) user.name = String(name);
  if (profileComplete !== undefined) user.profileComplete = Boolean(profileComplete);
  if (disabled !== undefined) user.disabled = Boolean(disabled);
  if (patientInfo !== undefined) user.patientInfo = { ...user.patientInfo, ...patientInfo };
  if (professionalInfo !== undefined) user.professionalInfo = { ...user.professionalInfo, ...professionalInfo };

  writeData('users', users); // Save to file
  logAdmin('update_user', { email: user.email, changes: { name, profileComplete, disabled, patientInfo: !!patientInfo, professionalInfo: !!professionalInfo } });
  res.json({
    email: user.email,
    name: user.name,
    role: user.role,
    profileComplete: user.profileComplete,
    disabled: user.disabled || false,
    patientInfo: user.patientInfo,
    professionalInfo: user.professionalInfo
  });
});

// Toggle user disabled status
app.post('/api/admin/users/:email/toggle-disable', (req, res) => {
  const { email } = req.params;
  const user = users.find(u => u.email.toLowerCase() === email.toLowerCase());
  if (!user) return res.status(404).json({ error: 'User not found' });

  user.disabled = !(user.disabled || false);
  logAdmin(user.disabled ? 'disable_user' : 'enable_user', { email: user.email, role: user.role });
  res.json({ email: user.email, disabled: user.disabled });
});

// Export data
app.get('/api/admin/export', (req, res) => {
  const { type, format } = req.query || {};

  let data = {};
  const timestamp = new Date().toISOString().replace(/[:.]/g, '-');

  if (type === 'users') {
    data = users.map(u => ({
      email: u.email,
      name: u.name,
      role: u.role,
      profileComplete: u.profileComplete || false,
      disabled: u.disabled || false,
      createdAt: u.createdAt || u.ts || new Date().toISOString()
    }));
  } else if (type === 'assignments') {
    data = patientAssignments.map(pa => ({
      patientEmail: pa.patientEmail,
      professionalEmail: pa.professionalEmail,
      professionalRole: pa.professionalRole,
      status: pa.status,
      assignedAt: pa.ts
    }));
  } else if (type === 'stats') {
    data = {
      users: users.length,
      doctors: users.filter(u => u.role === 'doctor').length,
      nutritionists: users.filter(u => u.role === 'nutritionist').length,
      coaches: users.filter(u => u.role === 'coach').length,
      patients: users.filter(u => u.role === 'patient').length,
      activeAssignments: patientAssignments.filter(pa => pa.status === 'accepted').length,
      totalPrescriptions: prescriptions.length,
      totalLabOrders: labOrders.length,
      totalDietPlans: dietPlans.length,
      totalCoachPrograms: coachPrograms.length,
      exportedAt: new Date().toISOString()
    };
  } else {
    return res.status(400).json({ error: 'Invalid export type' });
  }

  if (format === 'csv') {
    // Simple CSV export
    let csv = '';
    if (Array.isArray(data)) {
      if (data.length > 0) {
        const headers = Object.keys(data[0]).join(',');
        csv = headers + '\n' + data.map(row => Object.values(row).map(v => `"${String(v).replace(/"/g, '""')}"`).join(',')).join('\n');
      }
    } else {
      csv = Object.keys(data).map(k => `"${k}","${String(data[k]).replace(/"/g, '""')}"`).join('\n');
    }
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename=${type}-${timestamp}.csv`);
    return res.send('\ufeff' + csv); // BOM for Excel
  } else {
    res.setHeader('Content-Type', 'application/json');
    res.setHeader('Content-Disposition', `attachment; filename=${type}-${timestamp}.json`);
    return res.json(data);
  }
});

// Get system information
app.get('/api/admin/system-info', (_req, res) => {
  const memUsage = process.memoryUsage();
  const uptime = process.uptime();

  res.json({
    nodeVersion: process.version,
    platform: process.platform,
    uptime: Math.floor(uptime),
    uptimeFormatted: `${Math.floor(uptime / 86400)}d ${Math.floor((uptime % 86400) / 3600)}h ${Math.floor((uptime % 3600) / 60)}m`,
    memory: {
      rss: Math.round(memUsage.rss / 1024 / 1024), // MB
      heapTotal: Math.round(memUsage.heapTotal / 1024 / 1024),
      heapUsed: Math.round(memUsage.heapUsed / 1024 / 1024),
      external: Math.round(memUsage.external / 1024 / 1024)
    },
    timestamp: new Date().toISOString()
  });
});

// Persistent patient logs - loaded from JSON file
// Structure: { patientEmail: { meals: [], insulin: [], activity: [] } }
let patientLogsByEmail = readData('patientLogs');

// Helper to get or create patient logs
function getPatientLogs(patientEmail) {
  if (!patientLogsByEmail[patientEmail]) {
    patientLogsByEmail[patientEmail] = {
      meals: [],
      insulin: [],
      activity: []
    };
  }
  return patientLogsByEmail[patientEmail];
}

// Helper to save patient logs
function savePatientLogs() {
  writeData('patientLogs', patientLogsByEmail);
}

app.get('/api/patient/logs', (req, res) => {
  // For backward compatibility, if no patientEmail provided, return combined logs
  const { patientEmail } = req.query || {};
  if (patientEmail) {
    const logs = getPatientLogs(patientEmail);
    return res.json(logs);
  }
  // Fallback: combine all logs (for demo purposes)
  const allLogs = {
    meals: Object.values(patientLogsByEmail).flatMap(p => p.meals),
    insulin: Object.values(patientLogsByEmail).flatMap(p => p.insulin),
    activity: Object.values(patientLogsByEmail).flatMap(p => p.activity)
  };
  res.json(allLogs);
});

app.post('/api/patient/logs/meal', (req, res) => {
  const { carbs, note, patientEmail } = req.body || {};
  if (typeof carbs !== 'number') return res.status(400).json({ error: 'carbs must be a number' });
  const logs = patientEmail ? getPatientLogs(patientEmail) : getPatientLogs('default');
  const entry = { ts: new Date().toISOString(), carbs, note: note || '', patientEmail: patientEmail || 'default' };
  logs.meals.push(entry);
  savePatientLogs(); // Save to file
  res.status(201).json(entry);
});

app.post('/api/patient/logs/insulin', (req, res) => {
  const { units, type, patientEmail } = req.body || {};
  if (typeof units !== 'number') return res.status(400).json({ error: 'units must be a number' });
  const logs = patientEmail ? getPatientLogs(patientEmail) : getPatientLogs('default');
  const entry = { ts: new Date().toISOString(), units, type: type || 'bolus', patientEmail: patientEmail || 'default' };
  logs.insulin.push(entry);
  savePatientLogs(); // Save to file
  res.status(201).json(entry);
});

app.post('/api/patient/logs/activity', (req, res) => {
  const { minutes, kind, patientEmail } = req.body || {};
  if (typeof minutes !== 'number') return res.status(400).json({ error: 'minutes must be a number' });
  const logs = patientEmail ? getPatientLogs(patientEmail) : getPatientLogs('default');
  const entry = { ts: new Date().toISOString(), minutes, kind: kind || 'walk', patientEmail: patientEmail || 'default' };
  logs.activity.push(entry);
  savePatientLogs(); // Save to file
  res.status(201).json(entry);
});

// ================= Patient: Daily Goals & Progress =================
// Store goals per patient email
const patientGoalsByEmail = {};
const defaultGoals = { carbs: 150, insulin: 4, activity: 30 };

function getPatientGoals(patientEmail) {
  if (!patientGoalsByEmail[patientEmail]) {
    patientGoalsByEmail[patientEmail] = { ...defaultGoals };
  }
  return patientGoalsByEmail[patientEmail];
}

app.get('/api/patient/goals', (req, res) => {
  const { patientEmail } = req.query || {};
  const goals = patientEmail ? getPatientGoals(patientEmail) : defaultGoals;
  res.json(goals);
});

app.put('/api/patient/goals', (req, res) => {
  const { carbs, insulin, activity, patientEmail } = req.body || {};
  const goals = patientEmail ? getPatientGoals(patientEmail) : defaultGoals;
  if (carbs !== undefined) goals.carbs = Number(carbs) || goals.carbs;
  if (insulin !== undefined) goals.insulin = Number(insulin) || goals.insulin;
  if (activity !== undefined) goals.activity = Number(activity) || goals.activity;
  res.json(goals);
});
// Helper function to calculate steps from activity
function calculateStepsFromActivity(activities) {
  // Steps per minute based on activity kind
  const stepsPerMinute = {
    'walk': 100,        // مشي
    'running': 150,     // جري
    'jogging': 130,     // هرولة
    'cycling': 50,      // ركوب دراجة
    'swimming': 25,     // سباحة
    'yoga': 30,         // يوغا
    'gym': 40,          // تمارين جيم
    'sports': 120,      // رياضة
    'default': 100      // افتراضي: مشي
  };

  return activities.reduce((total, activity) => {
    const kind = (activity.kind || 'walk').toLowerCase();
    const stepsPerMin = stepsPerMinute[kind] || stepsPerMinute['default'];
    return total + (activity.minutes || 0) * stepsPerMin;
  }, 0);
}

app.get('/api/patient/goals/progress', (req, res) => {
  const { patientEmail } = req.query || {};
  const logs = patientEmail ? getPatientLogs(patientEmail) : getPatientLogs('default');
  const goals = patientEmail ? getPatientGoals(patientEmail) : defaultGoals;
  const today = new Date().toISOString().slice(0, 10);
  const carbsToday = logs.meals.filter((m) => m.ts.startsWith(today)).reduce((s, m) => s + m.carbs, 0);
  const insulinToday = logs.insulin.filter((m) => m.ts.startsWith(today)).length;
  const todayActivities = logs.activity.filter((m) => m.ts.startsWith(today));
  const activityToday = todayActivities.reduce((s, a) => s + a.minutes, 0);
  const stepsToday = calculateStepsFromActivity(todayActivities);

  res.json({
    carbs: { current: carbsToday, target: goals.carbs },
    insulin: { current: insulinToday, target: goals.insulin },
    activity: { current: activityToday, target: goals.activity },
    steps: stepsToday
  });
});

// ================= Shared: ID counter =================
let nextId = 1;

// ================= Patient: Reminders =================
// Store reminders per patient email (persisted)
let remindersByEmail = readData('reminders') || {}; // { patientEmail: [{ id, ts, type, time, message, enabled }] }

function saveReminders() {
  try {
    writeData('reminders', remindersByEmail);
  } catch (e) {
    console.error('Failed to persist reminders:', e);
  }
}

function getPatientReminders(patientEmail) {
  if (!remindersByEmail[patientEmail]) {
    remindersByEmail[patientEmail] = [];
  }
  return remindersByEmail[patientEmail];
}

app.get('/api/patient/reminders', (req, res) => {
  remindersByEmail = readData('reminders') || {};
  const { patientEmail } = req.query || {};
  const reminders = patientEmail ? getPatientReminders(patientEmail) : [];
  reminders.sort((a, b) => String(a.time).localeCompare(String(b.time)));
  res.json(reminders);
});
app.post('/api/patient/reminders', (req, res) => {
  try {
    let { type, time, message, patientEmail } = req.body || {};
    if (!type || !time) return res.status(400).json({ error: 'Missing fields' });
    patientEmail = String(patientEmail || 'default').toLowerCase();
    // Normalize time HH:MM
    if (/^\d{1,2}:\d{2}$/.test(time)) {
      const [h, m] = String(time).split(':');
      const hh = String(Math.max(0, Math.min(23, Number(h)))).padStart(2, '0');
      const mm = String(Math.max(0, Math.min(59, Number(m)))).padStart(2, '0');
      time = `${hh}:${mm}`;
    } else {
      const now = new Date();
      time = `${String(now.getHours()).padStart(2, '0')}:${String(now.getMinutes()).padStart(2, '0')}`;
    }

    remindersByEmail = readData('reminders') || {};
    const reminders = getPatientReminders(patientEmail);
    const item = { id: nextId++, ts: new Date().toISOString(), type, time, message: message || '', enabled: true, patientEmail };
    reminders.push(item);
    saveReminders();
    res.status(201).json(item);
  } catch (error) {
    console.error('Error in /api/patient/reminders POST:', error);
    res.status(500).json({ error: 'Internal server error' });
  }
});
app.put('/api/patient/reminders/:id', (req, res) => {
  remindersByEmail = readData('reminders') || {};
  const { patientEmail } = req.query || {};
  const id = Number(req.params.id);
  const reminders = patientEmail ? getPatientReminders(patientEmail) : getPatientReminders('default');
  const r = reminders.find((x) => x.id === id);
  if (!r) return res.status(404).json({ error: 'Reminder not found' });
  if (req.body.enabled !== undefined) r.enabled = Boolean(req.body.enabled);
  if (req.body.time) r.time = String(req.body.time);
  if (req.body.message !== undefined) r.message = String(req.body.message);
  saveReminders();
  res.json(r);
});
app.delete('/api/patient/reminders/:id', (req, res) => {
  remindersByEmail = readData('reminders') || {};
  const { patientEmail } = req.query || {};
  const id = Number(req.params.id);
  const reminders = patientEmail ? getPatientReminders(patientEmail) : getPatientReminders('default');
  const idx = reminders.findIndex((x) => x.id === id);
  if (idx < 0) return res.status(404).json({ error: 'Reminder not found' });
  reminders.splice(idx, 1);
  saveReminders();
  res.status(204).send();
});
app.get('/api/patient/reminders/check', (req, res) => {
  remindersByEmail = readData('reminders') || {};
  const { patientEmail } = req.query || {};
  const now = new Date();
  const h = String(now.getHours()).padStart(2, '0');
  const m = String(now.getMinutes()).padStart(2, '0');
  const currentTime = `${h}:${m}`;
  const reminders = patientEmail ? getPatientReminders(patientEmail) : getPatientReminders('default');
  const active = reminders.filter((r) => r.enabled && r.time === currentTime);
  res.json({ active: active.map((r) => ({ id: r.id, type: r.type, message: r.message })) });
});

// ================= Doctor: reports / prescriptions / labs =================
const prescriptions = []; // { id, ts, patientEmail, professionalEmail, drug, dose, note }
const labOrders = []; // { id, ts, patientEmail, professionalEmail, test, note }

// Helper function to get patient emails assigned to a professional
function getAssignedPatientEmails(professionalEmail) {
  const assignments = patientAssignments.filter(
    pa => pa.professionalEmail.toLowerCase() === String(professionalEmail).toLowerCase() &&
      pa.status === 'accepted'
  );
  return assignments.map(pa => pa.patientEmail.toLowerCase());
}

function estimateEA1c(avgGlucoseMgDl) {
  // DCCT formula eA1c(%) = (AvgGlucose + 46.7) / 28.7
  return Number(((avgGlucoseMgDl + 46.7) / 28.7).toFixed(2));
}

app.get('/api/doctor/reports/summary', (req, res) => {
  const { professionalEmail, patientEmail } = req.query || {};

  // If specific patient requested, get their data
  if (patientEmail && professionalEmail) {
    const assignedPatients = getAssignedPatientEmails(professionalEmail);
    if (!assignedPatients.includes(patientEmail.toLowerCase())) {
      return res.status(403).json({ error: 'Patient not assigned to this doctor' });
    }

    const logs = getPatientLogs(patientEmail);
    const today = new Date().toISOString().slice(0, 10);
    const recentMeals = logs.meals.filter((x) => x.ts.startsWith(today));
    const recentInsulin = logs.insulin.filter((x) => x.ts.startsWith(today));
    const recentActivity = logs.activity.filter((x) => x.ts.startsWith(today));

    // Get glucose data from logbook if available
    const logbook = getPatientLogbook(patientEmail);
    const recentGlucose = logbook.bloodSugar.slice(-72); // last 72 readings
    const avg = recentGlucose.length > 0
      ? recentGlucose.reduce((s, e) => s + e.value, 0) / recentGlucose.length
      : 0; // default if no data

    const eA1c = avg > 0 ? estimateEA1c(avg) : 0;
    const dosesToday = recentInsulin.length;
    const mealsToday = recentMeals.length;
    const activityMin = recentActivity.reduce((s, a) => s + a.minutes, 0);

    return res.json({ avgGlucose: Math.round(avg), eA1c, dosesToday, mealsToday, activityMin, patientEmail });
  }

  // Aggregate data for all assigned patients
  if (professionalEmail) {
    const assignedPatients = getAssignedPatientEmails(professionalEmail);
    if (assignedPatients.length === 0) {
      return res.json({ avgGlucose: 0, eA1c: 0, dosesToday: 0, mealsToday: 0, activityMin: 0, patientsCount: 0 });
    }

    const today = new Date().toISOString().slice(0, 10);
    let totalGlucose = 0;
    let glucoseCount = 0;
    let totalDoses = 0;
    let totalMeals = 0;
    let totalActivity = 0;

    assignedPatients.forEach(patientEmail => {
      const logs = getPatientLogs(patientEmail);
      const logbook = getPatientLogbook(patientEmail);

      const recentGlucose = logbook.bloodSugar.slice(-24);
      recentGlucose.forEach(g => {
        totalGlucose += g.value;
        glucoseCount++;
      });

      const recentInsulin = logs.insulin.filter((x) => x.ts.startsWith(today));
      const recentMeals = logs.meals.filter((x) => x.ts.startsWith(today));
      const recentActivity = logs.activity.filter((x) => x.ts.startsWith(today));

      totalDoses += recentInsulin.length;
      totalMeals += recentMeals.length;
      totalActivity += recentActivity.reduce((s, a) => s + a.minutes, 0);
    });

    const avg = glucoseCount > 0 ? totalGlucose / glucoseCount : 0;
    const eA1c = avg > 0 ? estimateEA1c(avg) : 0;

    return res.json({
      avgGlucose: Math.round(avg),
      eA1c,
      dosesToday: totalDoses,
      mealsToday: totalMeals,
      activityMin: totalActivity,
      patientsCount: assignedPatients.length
    });
  }

  // Fallback: Return zeros if no data
  res.json({ avgGlucose: 0, eA1c: 0, dosesToday: 0, mealsToday: 0, activityMin: 0 });
});

app.get('/api/doctor/reports/pdf', (req, res) => {
  const { professionalEmail } = req.query || {};

  // Get summary data
  let summaryData = { avgGlucose: 0, eA1c: 0, dosesToday: 0, mealsToday: 0, activityMin: 0 };
  let filteredPrescriptions = prescriptions;
  let assignedPatients = [];

  if (professionalEmail) {
    assignedPatients = getAssignedPatientEmails(professionalEmail);
    filteredPrescriptions = prescriptions.filter(
      rx => assignedPatients.includes(rx.patientEmail.toLowerCase()) ||
        rx.professionalEmail?.toLowerCase() === professionalEmail.toLowerCase()
    );

    // Get aggregated stats
    const today = new Date().toISOString().slice(0, 10);
    let totalGlucose = 0;
    let glucoseCount = 0;
    let totalDoses = 0;
    let totalMeals = 0;
    let totalActivity = 0;

    assignedPatients.forEach(patientEmail => {
      const logs = getPatientLogs(patientEmail);
      const logbook = getPatientLogbook(patientEmail);

      const recentGlucose = logbook.bloodSugar.slice(-24);
      recentGlucose.forEach(g => {
        totalGlucose += g.value;
        glucoseCount++;
      });

      const recentInsulin = logs.insulin.filter((x) => x.ts.startsWith(today));
      const recentMeals = logs.meals.filter((x) => x.ts.startsWith(today));
      const recentActivity = logs.activity.filter((x) => x.ts.startsWith(today));

      totalDoses += recentInsulin.length;
      totalMeals += recentMeals.length;
      totalActivity += recentActivity.reduce((s, a) => s + a.minutes, 0);
    });

    const avg = glucoseCount > 0 ? totalGlucose / glucoseCount : 0;
    summaryData = {
      avgGlucose: Math.round(avg),
      eA1c: avg > 0 ? estimateEA1c(avg) : 0,
      dosesToday: totalDoses,
      mealsToday: totalMeals,
      activityMin: totalActivity
    };
  }

  res.setHeader('Content-Type', 'application/pdf');
  res.setHeader('Content-Disposition', 'attachment; filename="report.pdf"');
  const doc = new PDFDocument({ margin: 40 });
  doc.pipe(res);
  doc.fontSize(18).text('Diabetes Care Report', { align: 'center' });
  doc.moveDown();
  doc.fontSize(12).text(`Generated: ${new Date().toLocaleString()}`);
  if (professionalEmail) {
    doc.fontSize(10).text(`Doctor: ${professionalEmail}`);
  }
  doc.moveDown();
  doc.text(`Average Glucose: ${summaryData.avgGlucose} mg/dL`);
  doc.text(`Estimated A1c (DCCT): ${summaryData.eA1c.toFixed(2)} %`);
  doc.text(`Insulin Doses Today: ${summaryData.dosesToday}`);
  doc.text(`Meals Today: ${summaryData.mealsToday}`);
  doc.text(`Activity Minutes Today: ${summaryData.activityMin}`);
  if (assignedPatients.length > 0) {
    doc.text(`Patients Count: ${assignedPatients.length}`);
  }
  doc.moveDown();
  doc.text('Prescriptions:', { underline: true });
  filteredPrescriptions.slice(-10).forEach((rx) => {
    doc.text(`- ${rx.ts} | ${rx.patientEmail} | ${rx.drug} ${rx.dose}`);
    if (rx.note) doc.text(`  note: ${rx.note}`);
  });
  doc.end();
});

app.get('/api/doctor/prescriptions', (req, res) => {
  const { professionalEmail } = req.query || {};

  if (professionalEmail) {
    // Filter prescriptions for assigned patients only
    const assignedPatients = getAssignedPatientEmails(professionalEmail);
    const filteredPrescriptions = prescriptions.filter(
      rx => assignedPatients.includes(rx.patientEmail.toLowerCase()) ||
        rx.professionalEmail?.toLowerCase() === professionalEmail.toLowerCase()
    );
    return res.json(filteredPrescriptions);
  }

  // Return all prescriptions if no filter (for backward compatibility)
  res.json(prescriptions);
});
app.post('/api/doctor/prescriptions', (req, res) => {
  const { patientEmail, drug, dose, note, professionalEmail } = req.body || {};
  if (!patientEmail || !drug || !dose) return res.status(400).json({ error: 'Missing fields' });

  // Verify patient is assigned to this professional (if professionalEmail provided)
  if (professionalEmail) {
    const assignedPatients = getAssignedPatientEmails(professionalEmail);
    if (!assignedPatients.includes(patientEmail.toLowerCase())) {
      return res.status(403).json({ error: 'Patient not assigned to this doctor' });
    }
  }

  const item = {
    id: nextId++,
    ts: new Date().toISOString(),
    patientEmail,
    professionalEmail: professionalEmail || null,
    drug,
    dose,
    note: note || ''
  };
  prescriptions.push(item);
  res.status(201).json(item);
});

app.get('/api/doctor/labs', (req, res) => {
  const { professionalEmail } = req.query || {};

  if (professionalEmail) {
    // Filter lab orders for assigned patients only
    const assignedPatients = getAssignedPatientEmails(professionalEmail);
    const filteredLabs = labOrders.filter(
      lab => assignedPatients.includes(lab.patientEmail.toLowerCase()) ||
        lab.professionalEmail?.toLowerCase() === professionalEmail.toLowerCase()
    );
    return res.json(filteredLabs);
  }

  // Return all lab orders if no filter (for backward compatibility)
  res.json(labOrders);
});
app.post('/api/doctor/labs', (req, res) => {
  const { patientEmail, test, note, professionalEmail } = req.body || {};
  if (!patientEmail || !test) return res.status(400).json({ error: 'Missing fields' });

  // Verify patient is assigned to this professional (if professionalEmail provided)
  if (professionalEmail) {
    const assignedPatients = getAssignedPatientEmails(professionalEmail);
    if (!assignedPatients.includes(patientEmail.toLowerCase())) {
      return res.status(403).json({ error: 'Patient not assigned to this doctor' });
    }
  }

  const item = {
    id: nextId++,
    ts: new Date().toISOString(),
    patientEmail,
    professionalEmail: professionalEmail || null,
    test,
    note: note || ''
  };
  labOrders.push(item);
  res.status(201).json(item);
});

// ================= Nutritionist: plans & feedback =================
const dietPlans = []; // { id, ts, patientEmail, professionalEmail, title, calories, meals }
const dietFeedback = []; // { id, ts, patientEmail, professionalEmail, text }

app.get('/api/nutritionist/plans', (req, res) => {
  const { professionalEmail } = req.query || {};

  if (professionalEmail) {
    // Filter plans for assigned patients only
    const assignedPatients = getAssignedPatientEmails(professionalEmail);
    const filteredPlans = dietPlans.filter(
      plan => assignedPatients.includes(plan.patientEmail.toLowerCase()) ||
        plan.professionalEmail?.toLowerCase() === professionalEmail.toLowerCase()
    );
    return res.json(filteredPlans);
  }

  // Return all plans if no filter (for backward compatibility)
  res.json(dietPlans);
});

app.post('/api/nutritionist/plans', (req, res) => {
  const { patientEmail, title, calories, meals, professionalEmail } = req.body || {};
  if (!patientEmail || !title) return res.status(400).json({ error: 'Missing fields' });

  // Verify patient is assigned to this professional (if professionalEmail provided)
  if (professionalEmail) {
    const assignedPatients = getAssignedPatientEmails(professionalEmail);
    if (!assignedPatients.includes(patientEmail.toLowerCase())) {
      return res.status(403).json({ error: 'Patient not assigned to this nutritionist' });
    }
  }

  const item = {
    id: nextId++,
    ts: new Date().toISOString(),
    patientEmail,
    professionalEmail: professionalEmail || null,
    title,
    calories: calories || null,
    meals: meals || []
  };
  dietPlans.push(item);
  res.status(201).json(item);
});

app.get('/api/nutritionist/feedback', (req, res) => {
  const { professionalEmail } = req.query || {};

  if (professionalEmail) {
    // Filter feedback for assigned patients only
    const assignedPatients = getAssignedPatientEmails(professionalEmail);
    const filteredFeedback = dietFeedback.filter(
      fb => assignedPatients.includes(fb.patientEmail.toLowerCase()) ||
        fb.professionalEmail?.toLowerCase() === professionalEmail.toLowerCase()
    );
    return res.json(filteredFeedback);
  }

  // Return all feedback if no filter (for backward compatibility)
  res.json(dietFeedback);
});

app.post('/api/nutritionist/feedback', (req, res) => {
  const { patientEmail, text, professionalEmail } = req.body || {};
  if (!patientEmail || !text) return res.status(400).json({ error: 'Missing fields' });

  // Verify patient is assigned to this professional (if professionalEmail provided)
  if (professionalEmail) {
    const assignedPatients = getAssignedPatientEmails(professionalEmail);
    if (!assignedPatients.includes(patientEmail.toLowerCase())) {
      return res.status(403).json({ error: 'Patient not assigned to this nutritionist' });
    }
  }

  const item = {
    id: nextId++,
    ts: new Date().toISOString(),
    patientEmail,
    professionalEmail: professionalEmail || null,
    text
  };
  dietFeedback.push(item);
  res.status(201).json(item);
});

// ================= Coach: programs & progress =================
const coachPrograms = []; // { id, ts, patientEmail, professionalEmail, title, weeklyTargetMinutes, exercises: [] }
const coachProgress = []; // { id, ts, patientEmail, professionalEmail, date, minutes }

// ================= Coach: Exercises =================
// Default exercises (fixed exercises available to all coaches)
const defaultExercises = [
  { id: 1, name: 'تمارين الإحماء', description: 'تمارين إحماء خفيفة للجسم', category: 'إحماء', youtubeUrl: null, isDefault: true },
  { id: 2, name: 'المشي السريع', description: 'المشي السريع لمدة 30 دقيقة', category: 'كارديو', youtubeUrl: null, isDefault: true },
  { id: 3, name: 'تمارين القوة', description: 'تمارين القوة الأساسية', category: 'قوة', youtubeUrl: null, isDefault: true },
  { id: 4, name: 'تمارين المرونة', description: 'تمارين الإطالة والمرونة', category: 'مرونة', youtubeUrl: null, isDefault: true },
  { id: 5, name: 'اليوغا', description: 'تمارين يوغا خفيفة', category: 'يوغا', youtubeUrl: null, isDefault: true },
];

// Custom exercises (coach-specific exercises)
const customExercises = []; // { id, ts, name, description, category, youtubeUrl, professionalEmail, isDefault: false }

app.get('/api/coach/programs', (req, res) => {
  const { professionalEmail } = req.query || {};

  if (professionalEmail) {
    // Filter programs for assigned patients only
    const assignedPatients = getAssignedPatientEmails(professionalEmail);
    const filteredPrograms = coachPrograms.filter(
      prog => assignedPatients.includes(prog.patientEmail.toLowerCase()) ||
        prog.professionalEmail?.toLowerCase() === professionalEmail.toLowerCase()
    );
    return res.json(filteredPrograms);
  }

  // Return all programs if no filter (for backward compatibility)
  res.json(coachPrograms);
});

app.post('/api/coach/programs', (req, res) => {
  const { patientEmail, title, weeklyTargetMinutes, professionalEmail, exercises } = req.body || {};

  if (!patientEmail || !title) {
    return res.status(400).json({ error: 'يرجى إدخال البريد الإلكتروني للمريض والعنوان' });
  }

  // Verify patient is assigned to this professional (if professionalEmail provided)
  // Note: Allow program creation even if patient is not yet assigned (for flexibility)
  // The coach can create programs for patients they plan to accept
  if (professionalEmail) {
    const assignedPatients = getAssignedPatientEmails(professionalEmail);
    if (!assignedPatients.includes(patientEmail.toLowerCase())) {
      // Log warning but allow creation (for demo purposes)
      // In production, you might want to enforce this
      console.warn(`Creating program for unassigned patient: ${patientEmail} by coach: ${professionalEmail}`);
    }
  }

  const item = {
    id: nextId++,
    ts: new Date().toISOString(),
    patientEmail: patientEmail.trim(),
    professionalEmail: professionalEmail || null,
    title: title.trim(),
    weeklyTargetMinutes: Number(weeklyTargetMinutes) || 150,
    exercises: Array.isArray(exercises) ? exercises : []
  };
  coachPrograms.push(item);
  res.status(201).json(item);
});

// Update program exercises
app.put('/api/coach/programs/:id/exercises', (req, res) => {
  const id = Number(req.params.id);
  const { exercises } = req.body || {};
  const program = coachPrograms.find(p => p.id === id);
  if (!program) return res.status(404).json({ error: 'Program not found' });

  program.exercises = Array.isArray(exercises) ? exercises : [];
  res.json(program);
});

app.get('/api/coach/progress', (req, res) => {
  const { professionalEmail, patientEmail } = req.query || {};

  if (professionalEmail) {
    // Filter progress for assigned patients only
    const assignedPatients = patientEmail
      ? [patientEmail.toLowerCase()]
      : getAssignedPatientEmails(professionalEmail);

    const filteredProgress = coachProgress.filter(
      prog => assignedPatients.includes(prog.patientEmail.toLowerCase()) ||
        prog.professionalEmail?.toLowerCase() === professionalEmail.toLowerCase()
    );
    return res.json(filteredProgress);
  }

  // If patientEmail only, filter by patient
  if (patientEmail) {
    const filteredProgress = coachProgress.filter(
      prog => prog.patientEmail.toLowerCase() === patientEmail.toLowerCase()
    );
    return res.json(filteredProgress);
  }

  // Return all progress if no filter (for backward compatibility)
  res.json(coachProgress);
});

app.post('/api/coach/progress', (req, res) => {
  const { patientEmail, date, minutes, professionalEmail } = req.body || {};
  if (!patientEmail || !minutes) return res.status(400).json({ error: 'Missing fields' });

  // Verify patient is assigned to this professional (if professionalEmail provided)
  if (professionalEmail) {
    const assignedPatients = getAssignedPatientEmails(professionalEmail);
    if (!assignedPatients.includes(patientEmail.toLowerCase())) {
      return res.status(403).json({ error: 'Patient not assigned to this coach' });
    }
  }

  const item = {
    id: nextId++,
    ts: new Date().toISOString(),
    patientEmail,
    professionalEmail: professionalEmail || null,
    date: date || new Date().toISOString().slice(0, 10),
    minutes: Number(minutes)
  };
  coachProgress.push(item);
  res.status(201).json(item);
});

// Get default exercises (available to all coaches)
app.get('/api/coach/exercises/default', (_req, res) => {
  res.json(defaultExercises);
});

// Get custom exercises for a coach
app.get('/api/coach/exercises/custom', (req, res) => {
  const { professionalEmail } = req.query || {};
  if (!professionalEmail) {
    return res.status(400).json({ error: 'Missing professionalEmail' });
  }
  const filtered = customExercises.filter(
    ex => ex.professionalEmail?.toLowerCase() === professionalEmail.toLowerCase()
  );
  res.json(filtered);
});

// Get all exercises (default + custom for a coach)
app.get('/api/coach/exercises', (req, res) => {
  const { professionalEmail } = req.query || {};
  let allExercises = [...defaultExercises];

  if (professionalEmail) {
    const coachCustomExercises = customExercises.filter(
      ex => ex.professionalEmail?.toLowerCase() === professionalEmail.toLowerCase()
    );
    allExercises = [...allExercises, ...coachCustomExercises];
  }

  res.json(allExercises);
});

// Get exercises by IDs (for patient view)
app.post('/api/coach/exercises/by-ids', (req, res) => {
  const { exerciseIds } = req.body || {};
  if (!Array.isArray(exerciseIds)) {
    return res.status(400).json({ error: 'exerciseIds must be an array' });
  }

  const allExercises = [...defaultExercises, ...customExercises];
  const requestedExercises = allExercises.filter(ex => exerciseIds.includes(ex.id));

  res.json(requestedExercises);
});

// Create custom exercise
app.post('/api/coach/exercises', (req, res) => {
  try {
    console.log('Received POST request to /api/coach/exercises');
    console.log('Request body:', req.body);
    console.log('Request headers:', req.headers);

    const { name, description, category, youtubeUrl, professionalEmail } = req.body || {};

    console.log('Parsed fields:', { name, description, category, youtubeUrl, professionalEmail });

    // Validate required fields
    if (!name || !name.trim()) {
      console.log('Validation failed: name is missing or empty');
      return res.status(400).json({ error: 'اسم التمرين مطلوب' });
    }
    if (!professionalEmail) {
      console.log('Validation failed: professionalEmail is missing');
      return res.status(400).json({ error: 'البريد الإلكتروني للكوتش مطلوب' });
    }

    // Validate YouTube URL format if provided
    let validYoutubeUrl = null;
    if (youtubeUrl && youtubeUrl.trim()) {
      const trimmedUrl = youtubeUrl.trim();
      // Extract video ID from various YouTube URL formats
      const youtubeRegex = /(?:youtube\.com\/(?:[^\/]+\/.+\/|(?:v|e(?:mbed)?)\/|.*[?&]v=)|youtu\.be\/)([^"&?\/\s]{11})/;
      const match = trimmedUrl.match(youtubeRegex);
      if (match) {
        const videoId = match[1];
        validYoutubeUrl = `https://www.youtube.com/embed/${videoId}`;
      } else {
        // If already in embed format, use as is
        if (trimmedUrl.includes('youtube.com/embed/')) {
          validYoutubeUrl = trimmedUrl;
        } else {
          // If URL doesn't match, just ignore it (optional field)
          console.warn(`Invalid YouTube URL format provided: ${trimmedUrl}, ignoring it`);
          validYoutubeUrl = null;
        }
      }
    }

    const item = {
      id: nextId++,
      ts: new Date().toISOString(),
      name: name.trim(),
      description: description ? description.trim() : '',
      category: category || 'عام',
      youtubeUrl: validYoutubeUrl,
      professionalEmail: professionalEmail.trim(),
      isDefault: false
    };

    console.log('Creating exercise item:', item);
    customExercises.push(item);
    console.log('Exercise added successfully. Total custom exercises:', customExercises.length);
    res.status(201).json(item);
  } catch (error) {
    console.error('Error creating exercise:', error);
    console.error('Error stack:', error.stack);
    res.status(500).json({ error: 'حدث خطأ أثناء إنشاء التمرين', details: error.message });
  }
});

// Update custom exercise
app.put('/api/coach/exercises/:id', (req, res) => {
  const id = Number(req.params.id);
  const { name, description, category, youtubeUrl, professionalEmail } = req.body || {};

  const exercise = customExercises.find(ex => ex.id === id);
  if (!exercise) return res.status(404).json({ error: 'Exercise not found' });

  // Verify ownership
  if (professionalEmail && exercise.professionalEmail?.toLowerCase() !== professionalEmail.toLowerCase()) {
    return res.status(403).json({ error: 'Not authorized to update this exercise' });
  }

  if (name !== undefined) exercise.name = name;
  if (description !== undefined) exercise.description = description;
  if (category !== undefined) exercise.category = category;

  if (youtubeUrl !== undefined) {
    if (youtubeUrl === null || youtubeUrl === '') {
      exercise.youtubeUrl = null;
    } else {
      // Validate YouTube URL format
      const youtubeRegex = /(?:youtube\.com\/(?:[^\/]+\/.+\/|(?:v|e(?:mbed)?)\/|.*[?&]v=)|youtu\.be\/)([^"&?\/\s]{11})/;
      const match = youtubeUrl.match(youtubeRegex);
      if (match) {
        const videoId = match[1];
        exercise.youtubeUrl = `https://www.youtube.com/embed/${videoId}`;
      } else if (youtubeUrl.includes('youtube.com/embed/')) {
        exercise.youtubeUrl = youtubeUrl;
      } else {
        return res.status(400).json({ error: 'Invalid YouTube URL format' });
      }
    }
  }

  res.json(exercise);
});

// Delete custom exercise
app.delete('/api/coach/exercises/:id', (req, res) => {
  const id = Number(req.params.id);
  const { professionalEmail } = req.query || {};

  const idx = customExercises.findIndex(ex => ex.id === id);
  if (idx < 0) return res.status(404).json({ error: 'Exercise not found' });

  const exercise = customExercises[idx];
  // Verify ownership
  if (professionalEmail && exercise.professionalEmail?.toLowerCase() !== professionalEmail.toLowerCase()) {
    return res.status(403).json({ error: 'Not authorized to delete this exercise' });
  }

  customExercises.splice(idx, 1);
  res.status(204).send();
});

// ================= Coach: Sessions & Appointments =================
const coachSessions = []; // { id, ts, patientEmail, professionalEmail, date, time, duration, status, notes, type }

app.get('/api/coach/sessions', (req, res) => {
  const { professionalEmail, patientEmail, date, status } = req.query || {};
  let filtered = [...coachSessions];

  if (professionalEmail) {
    filtered = filtered.filter(s => s.professionalEmail?.toLowerCase() === professionalEmail.toLowerCase());
  }
  if (patientEmail) {
    filtered = filtered.filter(s => s.patientEmail?.toLowerCase() === patientEmail.toLowerCase());
  }
  if (date) {
    filtered = filtered.filter(s => s.date === date);
  }
  if (status) {
    filtered = filtered.filter(s => s.status === status);
  }

  res.json(filtered.sort((a, b) => new Date(`${a.date}T${a.time || '00:00'}`) - new Date(`${b.date}T${b.time || '00:00'}`)));
});

app.post('/api/coach/sessions', (req, res) => {
  const { patientEmail, date, time, duration, notes, type, professionalEmail } = req.body || {};
  if (!patientEmail || !date || !time || !professionalEmail) {
    return res.status(400).json({ error: 'Missing required fields' });
  }

  // Verify patient is assigned
  const assignedPatients = getAssignedPatientEmails(professionalEmail);
  if (!assignedPatients.includes(patientEmail.toLowerCase())) {
    return res.status(403).json({ error: 'Patient not assigned to this coach' });
  }

  const item = {
    id: nextId++,
    ts: new Date().toISOString(),
    patientEmail,
    professionalEmail,
    date,
    time,
    duration: Number(duration) || 60,
    status: 'scheduled',
    notes: notes || '',
    type: type || 'session'
  };
  coachSessions.push(item);
  res.status(201).json(item);
});

app.put('/api/coach/sessions/:id', (req, res) => {
  const id = Number(req.params.id);
  const { date, time, duration, status, notes, professionalEmail } = req.body || {};

  const session = coachSessions.find(s => s.id === id);
  if (!session) return res.status(404).json({ error: 'Session not found' });

  if (professionalEmail && session.professionalEmail?.toLowerCase() !== professionalEmail.toLowerCase()) {
    return res.status(403).json({ error: 'Not authorized to update this session' });
  }

  if (date !== undefined) session.date = date;
  if (time !== undefined) session.time = time;
  if (duration !== undefined) session.duration = Number(duration);
  if (status !== undefined) session.status = status;
  if (notes !== undefined) session.notes = notes;

  res.json(session);
});

app.delete('/api/coach/sessions/:id', (req, res) => {
  const id = Number(req.params.id);
  const { professionalEmail } = req.query || {};

  const idx = coachSessions.findIndex(s => s.id === id);
  if (idx < 0) return res.status(404).json({ error: 'Session not found' });

  const session = coachSessions[idx];
  if (professionalEmail && session.professionalEmail?.toLowerCase() !== professionalEmail.toLowerCase()) {
    return res.status(403).json({ error: 'Not authorized to delete this session' });
  }

  coachSessions.splice(idx, 1);
  res.status(204).send();
});

// ================= Coach: Patient Evaluations =================
const coachEvaluations = []; // { id, ts, patientEmail, professionalEmail, date, score, strengths, weaknesses, recommendations, notes }

app.get('/api/coach/evaluations', (req, res) => {
  const { professionalEmail, patientEmail } = req.query || {};
  let filtered = [...coachEvaluations];

  if (professionalEmail) {
    filtered = filtered.filter(e => e.professionalEmail?.toLowerCase() === professionalEmail.toLowerCase());
  }
  if (patientEmail) {
    filtered = filtered.filter(e => e.patientEmail?.toLowerCase() === patientEmail.toLowerCase());
  }

  res.json(filtered.sort((a, b) => new Date(b.date || b.ts) - new Date(a.date || a.ts)));
});

app.post('/api/coach/evaluations', (req, res) => {
  const { patientEmail, date, score, strengths, weaknesses, recommendations, notes, professionalEmail } = req.body || {};
  if (!patientEmail || !professionalEmail) {
    return res.status(400).json({ error: 'Missing required fields' });
  }

  // Verify patient is assigned
  const assignedPatients = getAssignedPatientEmails(professionalEmail);
  if (!assignedPatients.includes(patientEmail.toLowerCase())) {
    return res.status(403).json({ error: 'Patient not assigned to this coach' });
  }

  const item = {
    id: nextId++,
    ts: new Date().toISOString(),
    patientEmail,
    professionalEmail,
    date: date || new Date().toISOString().slice(0, 10),
    score: score ? Number(score) : null,
    strengths: strengths || [],
    weaknesses: weaknesses || [],
    recommendations: recommendations || [],
    notes: notes || ''
  };
  coachEvaluations.push(item);
  res.status(201).json(item);
});

app.put('/api/coach/evaluations/:id', (req, res) => {
  const id = Number(req.params.id);
  const { score, strengths, weaknesses, recommendations, notes, professionalEmail } = req.body || {};

  const evaluation = coachEvaluations.find(e => e.id === id);
  if (!evaluation) return res.status(404).json({ error: 'Evaluation not found' });

  if (professionalEmail && evaluation.professionalEmail?.toLowerCase() !== professionalEmail.toLowerCase()) {
    return res.status(403).json({ error: 'Not authorized to update this evaluation' });
  }

  if (score !== undefined) evaluation.score = score ? Number(score) : null;
  if (strengths !== undefined) evaluation.strengths = Array.isArray(strengths) ? strengths : [];
  if (weaknesses !== undefined) evaluation.weaknesses = Array.isArray(weaknesses) ? weaknesses : [];
  if (recommendations !== undefined) evaluation.recommendations = Array.isArray(recommendations) ? recommendations : [];
  if (notes !== undefined) evaluation.notes = notes;

  res.json(evaluation);
});

app.delete('/api/coach/evaluations/:id', (req, res) => {
  const id = Number(req.params.id);
  const { professionalEmail } = req.query || {};

  const idx = coachEvaluations.findIndex(e => e.id === id);
  if (idx < 0) return res.status(404).json({ error: 'Evaluation not found' });

  const evaluation = coachEvaluations[idx];
  if (professionalEmail && evaluation.professionalEmail?.toLowerCase() !== professionalEmail.toLowerCase()) {
    return res.status(403).json({ error: 'Not authorized to delete this evaluation' });
  }

  coachEvaluations.splice(idx, 1);
  res.status(204).send();
});

// ================= Coach: Patient Notes =================
const coachPatientNotes = []; // { id, ts, patientEmail, professionalEmail, note, category, tags }

app.get('/api/coach/patient-notes', (req, res) => {
  const { professionalEmail, patientEmail, category } = req.query || {};
  let filtered = [...coachPatientNotes];

  if (professionalEmail) {
    filtered = filtered.filter(n => n.professionalEmail?.toLowerCase() === professionalEmail.toLowerCase());
  }
  if (patientEmail) {
    filtered = filtered.filter(n => n.patientEmail?.toLowerCase() === patientEmail.toLowerCase());
  }
  if (category) {
    filtered = filtered.filter(n => n.category === category);
  }

  res.json(filtered.sort((a, b) => new Date(b.ts) - new Date(a.ts)));
});

app.post('/api/coach/patient-notes', (req, res) => {
  const { patientEmail, note, category, tags, professionalEmail } = req.body || {};
  if (!patientEmail || !note || !professionalEmail) {
    return res.status(400).json({ error: 'Missing required fields' });
  }

  // Verify patient is assigned
  const assignedPatients = getAssignedPatientEmails(professionalEmail);
  if (!assignedPatients.includes(patientEmail.toLowerCase())) {
    return res.status(403).json({ error: 'Patient not assigned to this coach' });
  }

  const item = {
    id: nextId++,
    ts: new Date().toISOString(),
    patientEmail,
    professionalEmail,
    note,
    category: category || 'general',
    tags: Array.isArray(tags) ? tags : []
  };
  coachPatientNotes.push(item);
  res.status(201).json(item);
});

app.put('/api/coach/patient-notes/:id', (req, res) => {
  const id = Number(req.params.id);
  const { note, category, tags, professionalEmail } = req.body || {};

  const patientNote = coachPatientNotes.find(n => n.id === id);
  if (!patientNote) return res.status(404).json({ error: 'Note not found' });

  if (professionalEmail && patientNote.professionalEmail?.toLowerCase() !== professionalEmail.toLowerCase()) {
    return res.status(403).json({ error: 'Not authorized to update this note' });
  }

  if (note !== undefined) patientNote.note = note;
  if (category !== undefined) patientNote.category = category;
  if (tags !== undefined) patientNote.tags = Array.isArray(tags) ? tags : [];

  res.json(patientNote);
});

app.delete('/api/coach/patient-notes/:id', (req, res) => {
  const id = Number(req.params.id);
  const { professionalEmail } = req.query || {};

  const idx = coachPatientNotes.findIndex(n => n.id === id);
  if (idx < 0) return res.status(404).json({ error: 'Note not found' });

  const patientNote = coachPatientNotes[idx];
  if (professionalEmail && patientNote.professionalEmail?.toLowerCase() !== professionalEmail.toLowerCase()) {
    return res.status(403).json({ error: 'Not authorized to delete this note' });
  }

  coachPatientNotes.splice(idx, 1);
  res.status(204).send();
});

// ================= Coach: Advanced Statistics =================
// Old coach statistics endpoint removed - replaced by new one below

// ================= Patient: Get all plans =================
app.get('/api/patient/plans', (req, res) => {
  const { patientEmail } = req.query || {};
  if (!patientEmail) return res.status(400).json({ error: 'Missing patientEmail' });

  const treatmentPlans = prescriptions
    .filter(p => p.patientEmail.toLowerCase() === String(patientEmail).toLowerCase())
    .map(p => ({
      id: p.id,
      type: 'treatment',
      title: 'خطة العلاج',
      subtitle: `العلاج: ${p.drug}`,
      description: `الجرعة: ${p.dose}${p.note ? `. ${p.note}` : ''}`,
      from: 'من الطبيب',
      createdAt: p.ts
    }));

  const dietaryPlans = dietPlans
    .filter(p => p.patientEmail.toLowerCase() === String(patientEmail).toLowerCase())
    .map(p => ({
      id: p.id,
      type: 'dietary',
      title: 'الخطة الغذائية',
      subtitle: p.title,
      description: p.meals && p.meals.length > 0
        ? p.meals.join('\n')
        : `خطة غذائية ${p.calories ? `بـ ${p.calories} سعرة حرارية` : 'متوازنة'}`,
      calories: p.calories,
      meals: p.meals,
      from: 'من أخصائي التغذية',
      createdAt: p.ts
    }));

  const exercisePlans = coachPrograms
    .filter(p => p.patientEmail.toLowerCase() === String(patientEmail).toLowerCase())
    .map(p => ({
      id: p.id,
      type: 'exercise',
      title: 'خطة التمارين',
      subtitle: p.title,
      description: `الهدف الأسبوعي: ${p.weeklyTargetMinutes} دقيقة من النشاط البدني. مارس التمارين بانتظام واتبع جدول التدريبات الموصى به.`,
      weeklyTargetMinutes: p.weeklyTargetMinutes,
      exercises: p.exercises || [],
      from: 'من الكوتش',
      createdAt: p.ts
    }));

  res.json({
    treatment: treatmentPlans,
    dietary: dietaryPlans,
    exercise: exercisePlans
  });
});

// ================= Community: threads & posts =================
const threads = []; // { id, ts, title, posts: [{ id, ts, author, text }] }
app.get('/api/community/threads', (_req, res) => res.json(threads));
app.post('/api/community/threads', (req, res) => {
  const { title } = req.body || {};
  if (!title) return res.status(400).json({ error: 'Missing title' });
  const t = { id: nextId++, ts: new Date().toISOString(), title, posts: [] };
  threads.push(t);
  res.status(201).json(t);
});
app.post('/api/community/threads/:id/posts', (req, res) => {
  const id = Number(req.params.id);
  const { author, text } = req.body || {};
  const t = threads.find((x) => x.id === id);
  if (!t) return res.status(404).json({ error: 'Thread not found' });
  if (!text) return res.status(400).json({ error: 'Missing text' });
  const p = { id: nextId++, ts: new Date().toISOString(), author: author || 'anonymous', text };
  t.posts.push(p);
  res.status(201).json(p);
});

// ================= Chat: rooms & messages =================
// Persistent rooms - loaded from JSON file
let rooms = readData('rooms'); // { id, ts, participants: string[], messages: [{ id, ts, from, text }] }

// Helper to save rooms
function saveRooms() {
  writeData('rooms', rooms);
}
app.get('/api/chat/rooms', (req, res) => {
  // Reload rooms to get latest data
  rooms = readData('rooms');

  // If userEmail is provided, filter to show only rooms where user is a participant
  const { userEmail } = req.query || {};
  if (userEmail) {
    const userEmailLower = String(userEmail).toLowerCase().trim();
    const userRooms = rooms.filter(room => {
      if (!room.participants || room.participants.length !== 2) return false; // Only 2-participant rooms
      return room.participants.some(p => String(p).toLowerCase() === userEmailLower);
    });
    return res.json(userRooms);
  }

  res.json(rooms);
});
app.post('/api/chat/rooms', (req, res) => {
  // Reload rooms to get latest data
  rooms = readData('rooms');

  const { participants } = req.body || {};
  // Force one-on-one conversations only (exactly 2 participants)
  if (!Array.isArray(participants) || participants.length !== 2) {
    return res.status(400).json({ error: 'المحادثات يجب أن تكون بين شخصين فقط' });
  }

  // Normalize participants (trim and lowercase for comparison)
  const normalizedParticipants = participants.map(p => String(p).trim().toLowerCase());

  // Check if room already exists with same participants (case-insensitive, to avoid duplicates)
  const existingRoom = rooms.find(room => {
    const roomParticipants = (room.participants || []).map(p => String(p).trim().toLowerCase());
    if (roomParticipants.length !== 2) return false; // Only check 2-participant rooms
    const sorted1 = [...roomParticipants].sort();
    const sorted2 = [...normalizedParticipants].sort();
    return JSON.stringify(sorted1) === JSON.stringify(sorted2);
  });

  if (existingRoom) {
    return res.json(existingRoom); // Return existing room instead of creating duplicate
  }

  // Keep original case for participants
  const r = {
    id: nextId++,
    ts: new Date().toISOString(),
    participants: participants.map(p => String(p).trim()),
    messages: []
  };
  rooms.push(r);
  saveRooms(); // Save to file
  res.status(201).json(r);
});
app.get('/api/chat/rooms/:id/messages', (req, res) => {
  // Reload rooms to get latest data
  rooms = readData('rooms');

  const id = Number(req.params.id);
  const r = rooms.find((x) => x.id === id);
  if (!r) return res.status(404).json({ error: 'Room not found' });
  res.json(r.messages || []);
});
app.post('/api/chat/rooms/:id/messages', (req, res) => {
  // Reload rooms to get latest data
  rooms = readData('rooms');

  const id = Number(req.params.id);
  const r = rooms.find((x) => x.id === id);
  if (!r) return res.status(404).json({ error: 'Room not found' });
  const { from, text, senderEmail } = req.body || {};
  if (!text) return res.status(400).json({ error: 'Missing text' });

  // Get sender name from email if provided
  let senderName = from || 'anonymous';
  if (senderEmail) {
    const allUsers = readData('users');
    const sender = allUsers.find(u => u.email.toLowerCase() === senderEmail.toLowerCase());
    if (sender) {
      senderName = sender.name || sender.email;
    }
  }

  const m = {
    id: nextId++,
    ts: new Date().toISOString(),
    from: senderName,
    senderEmail: senderEmail || null,
    text
  };
  r.messages.push(m);
  saveRooms(); // Save to file
  res.status(201).json(m);
});

// ================= Communication: Conversations & Messages =================

// Helper to get user info from email
function getUserInfo(email) {
  if (!email) return null;

  // Reload users to get latest data
  const allUsers = readData('users');
  const user = allUsers.find(u => u.email.toLowerCase() === email.toLowerCase());

  if (user) {
    // Get role label in Arabic
    const roleLabels = {
      'patient': 'مريض',
      'doctor': 'طبيب',
      'nutritionist': 'أخصائي تغذية',
      'coach': 'كوتش',
      'admin': 'مدير'
    };

    // Get initials for avatar
    const getInitials = (name) => {
      if (!name) return '?';
      const parts = name.split(' ');
      if (parts.length >= 2) {
        return (parts[0][0] + parts[parts.length - 1][0]).toUpperCase().replace(/[^A-Z]/g, '');
      }
      return name.substring(0, 2).toUpperCase().replace(/[^A-Z]/g, '') || '?';
    };

    return {
      name: user.name || email.split('@')[0],
      role: roleLabels[user.role] || user.role || 'مستخدم',
      avatar: getInitials(user.name || email),
      email: user.email
    };
  }

  // Fallback if user not found
  return {
    name: email.split('@')[0],
    role: 'مستخدم',
    avatar: email.substring(0, 2).toUpperCase(),
    email: email
  };
}

// Get available users for the current user (patients can see professionals, professionals can see their patients)
app.get('/api/communication/available-users', (req, res) => {
  const { currentUserEmail } = req.query || {};
  if (!currentUserEmail) {
    return res.status(400).json({ error: 'Missing currentUserEmail' });
  }

  // Reload data
  const allUsers = readData('users');
  const patientAssignments = readData('patientAssignments');
  const currentUser = allUsers.find(u => u.email.toLowerCase() === currentUserEmail.toLowerCase());

  if (!currentUser) {
    return res.json([]);
  }

  let availableUsers = [];

  if (currentUser.role === 'patient') {
    // Patients can see their assigned professionals
    const assignments = patientAssignments.filter(
      pa => pa.patientEmail.toLowerCase() === currentUserEmail.toLowerCase() && pa.status === 'accepted'
    );

    availableUsers = assignments.map(pa => {
      const prof = allUsers.find(u => u.email.toLowerCase() === pa.professionalEmail.toLowerCase());
      if (prof) {
        return getUserInfo(prof.email);
      }
      return null;
    }).filter(Boolean);
  } else if (['doctor', 'nutritionist', 'coach'].includes(currentUser.role)) {
    // Professionals can see their accepted patients
    const assignments = patientAssignments.filter(
      pa => pa.professionalEmail.toLowerCase() === currentUserEmail.toLowerCase() && pa.status === 'accepted'
    );

    availableUsers = assignments.map(pa => {
      const patient = allUsers.find(u => u.email.toLowerCase() === pa.patientEmail.toLowerCase());
      if (patient) {
        return getUserInfo(patient.email);
      }
      return null;
    }).filter(Boolean);

    // Also show other professionals of the same type
    const otherProfessionals = allUsers.filter(
      u => u.role === currentUser.role &&
        u.email.toLowerCase() !== currentUserEmail.toLowerCase() &&
        u.profileComplete
    );

    availableUsers = availableUsers.concat(
      otherProfessionals.map(u => getUserInfo(u.email))
    );
  }

  res.json(availableUsers);
});

// Get conversations list with user info
app.get('/api/communication/conversations', (req, res) => {
  // Reload rooms to get latest data
  rooms = readData('rooms');

  const { currentUserEmail } = req.query || {};
  if (!currentUserEmail) {
    return res.status(400).json({ error: 'Missing currentUserEmail' });
  }

  // Filter rooms to include only those where current user is a participant
  const userRooms = rooms.filter(room =>
    room.participants &&
    room.participants.some(p => p.toLowerCase() === currentUserEmail.toLowerCase())
  );

  // Get all rooms and map them to conversations with user info
  const conversations = userRooms.map((room) => {
    // Get the other participant (not the current user)
    const otherParticipantEmail = room.participants?.find(
      p => p.toLowerCase() !== currentUserEmail.toLowerCase()
    ) || room.participants?.[0];

    const otherUser = getUserInfo(otherParticipantEmail);

    // Get last message
    const lastMessage = room.messages && room.messages.length > 0
      ? room.messages[room.messages.length - 1]
      : null;

    return {
      id: room.id,
      name: otherUser?.name || 'مستخدم',
      role: otherUser?.role || 'مستخدم',
      avatar: otherUser?.avatar || '?',
      email: otherUser?.email || otherParticipantEmail,
      lastMessageTime: lastMessage?.ts || room.ts,
      lastMessage: lastMessage?.text || null
    };
  });

  res.json(conversations);
});

// Get all messages (across all rooms)
app.get('/api/communication/messages', (req, res) => {
  // Reload rooms to get latest data
  rooms = readData('rooms');

  const { currentUserEmail } = req.query || {};

  const allMessages = [];
  rooms.forEach((room) => {
    // Only include messages from rooms where current user is a participant
    if (currentUserEmail && room.participants) {
      const isParticipant = room.participants.some(p =>
        String(p).toLowerCase() === String(currentUserEmail).toLowerCase()
      );
      if (!isParticipant) return;
    }

    if (room.messages && room.messages.length > 0) {
      room.messages.forEach((msg) => {
        allMessages.push({
          ...msg,
          roomId: room.id,
          roomParticipants: room.participants
        });
      });
    }
  });

  // Sort by timestamp (newest first)
  allMessages.sort((a, b) => new Date(b.ts) - new Date(a.ts));

  res.json(allMessages);
});

// ================= Patient: Logbook =================
// Persistent logbook per patient email - loaded from JSON file
let logbookByEmail = readData('logbook'); // { patientEmail: { bloodSugar: [], meals: [], moods: [] } }

function getPatientLogbook(patientEmail) {
  if (!logbookByEmail[patientEmail]) {
    logbookByEmail[patientEmail] = {
      bloodSugar: [],
      meals: [],
      moods: [],
      weight: [],
      symptoms: []
    };
  }
  return logbookByEmail[patientEmail];
}

// Helper to save logbook
function saveLogbook() {
  writeData('logbook', logbookByEmail);
}

app.get('/api/patient/logbook', (req, res) => {
  const { patientEmail } = req.query || {};
  const logbook = patientEmail ? getPatientLogbook(patientEmail) : getPatientLogbook('default');
  // For new users, only return data from last 30 days
  const thirtyDaysAgo = new Date();
  thirtyDaysAgo.setDate(thirtyDaysAgo.getDate() - 30);
  const filteredLogbook = {
    ...logbook,
    bloodSugar: logbook.bloodSugar.filter(g => {
      const readingDate = new Date(g.ts || g.time);
      return readingDate >= thirtyDaysAgo;
    })
  };
  res.json(filteredLogbook);
});

// Endpoint to clear old data for a patient
app.delete('/api/patient/logbook/clear-old', (req, res) => {
  const { patientEmail } = req.query || {};
  const logbook = patientEmail ? getPatientLogbook(patientEmail) : getPatientLogbook('default');
  // Keep only data from last 7 days
  const sevenDaysAgo = new Date();
  sevenDaysAgo.setDate(sevenDaysAgo.getDate() - 7);
  logbook.bloodSugar = logbook.bloodSugar.filter(g => {
    const readingDate = new Date(g.ts || g.time);
    return readingDate >= sevenDaysAgo;
  });
  saveLogbook(); // Save to file
  res.json({ message: 'Old data cleared', remaining: logbook.bloodSugar.length });
});

app.post('/api/patient/logbook/blood-sugar', (req, res) => {
  const { value, time, notes, patientEmail } = req.body || {};
  if (typeof value !== 'number') return res.status(400).json({ error: 'value must be a number' });
  const logbook = getPatientLogbook(patientEmail || 'default');
  const entry = { id: nextId++, value, time: time || new Date().toISOString(), notes: notes || '', ts: new Date().toISOString(), patientEmail: patientEmail || 'default' };
  logbook.bloodSugar.push(entry);
  saveLogbook(); // Save to file
  res.status(201).json(entry);
});

app.get('/api/patient/logbook/analyze', (req, res) => {
  const { patientEmail } = req.query || {};
  const logbook = getPatientLogbook(patientEmail || 'default');
  const recent = logbook.bloodSugar.slice(-14); // last 14 readings
  if (recent.length === 0) return res.json({ insight: 'لا توجد بيانات متاحة للتحليل' });
  const avg = recent.reduce((s, e) => s + e.value, 0) / recent.length;
  const high = recent.filter(e => e.value > 180).length;
  const low = recent.filter(e => e.value < 70).length;
  let insight = `المتوسط: ${Math.round(avg)} ملغم/ديسيلتر. `;
  if (high > 0) insight += `قراءات مرتفعة: ${high}. `;
  if (low > 0) insight += `قراءات منخفضة: ${low}. `;
  if (high === 0 && low === 0) insight += 'مستوياتك ضمن النطاق المستهدف.';
  res.json({ insight, avg: Math.round(avg), high, low });
});

app.post('/api/patient/logbook/meal', (req, res) => {
  const { details, time, patientEmail } = req.body || {};
  if (!details) return res.status(400).json({ error: 'Missing details' });
  const logbook = getPatientLogbook(patientEmail || 'default');
  const entry = { id: nextId++, details, time: time || new Date().toISOString(), ts: new Date().toISOString(), patientEmail: patientEmail || 'default' };
  logbook.meals.push(entry);
  saveLogbook(); // Save to file
  res.status(201).json(entry);
});

app.post('/api/patient/logbook/mood', (req, res) => {
  const { mood, patientEmail } = req.body || {};
  if (!mood) return res.status(400).json({ error: 'Missing mood' });
  const logbook = getPatientLogbook(patientEmail || 'default');
  const entry = { id: nextId++, mood, ts: new Date().toISOString(), patientEmail: patientEmail || 'default' };
  logbook.moods.push(entry);
  saveLogbook(); // Save to file
  res.status(201).json(entry);
});

app.post('/api/patient/logbook/weight', (req, res) => {
  const { weight, patientEmail } = req.body || {};
  if (!weight || typeof weight !== 'number' || weight <= 0) {
    return res.status(400).json({ error: 'Invalid weight' });
  }
  const logbook = getPatientLogbook(patientEmail || 'default');
  const entry = { id: nextId++, value: weight, ts: new Date().toISOString(), patientEmail: patientEmail || 'default' };
  logbook.weight.push(entry);
  saveLogbook(); // Save to file
  res.status(201).json(entry);
});

app.get('/api/patient/logbook/symptoms', (req, res) => {
  const { patientEmail } = req.query || {};
  const logbook = getPatientLogbook(patientEmail || 'default');
  res.json({ symptoms: logbook.symptoms || [] });
});

app.post('/api/patient/logbook/symptom', (req, res) => {
  const { symptom, severity, notes, relatedGlucose, patientEmail } = req.body || {};
  if (!symptom) {
    return res.status(400).json({ error: 'Missing symptom' });
  }
  const logbook = getPatientLogbook(patientEmail || 'default');
  const entry = {
    id: nextId++,
    symptom: String(symptom).trim(),
    severity: severity || 'moderate',
    notes: notes || '',
    relatedGlucose: relatedGlucose || null,
    ts: new Date().toISOString(),
    patientEmail: patientEmail || 'default'
  };
  logbook.symptoms.push(entry);
  saveLogbook(); // Save to file
  res.status(201).json(entry);
});

// Daily tips endpoint
app.get('/api/patient/daily-tips', (req, res) => {
  const { patientEmail } = req.query || {};

  const tips = [
    { tip: 'تأكد من شرب كمية كافية من الماء يومياً (8-10 أكواب) للمساعدة في تنظيم مستويات السكر في الدم.', source: 'جمعية السكري الأمريكية' },
    { tip: 'مارس التمارين الرياضية لمدة 30 دقيقة على الأقل يومياً للمساعدة في تحسين حساسية الأنسولين.', source: 'منظمة الصحة العالمية' },
    { tip: 'راقب مستويات السكر في الدم بانتظام واكتب النتائج في سجل يومي لمتابعة التقدم.', source: 'الجمعية السعودية للسكري' },
    { tip: 'تناول وجبات متوازنة تحتوي على الكربوهيدرات المعقدة والبروتين والدهون الصحية.', source: 'الجمعية السعودية للسكري' },
    { tip: 'احصل على قسط كافٍ من النوم (7-9 ساعات) للمساعدة في تنظيم مستويات السكر والهرمونات.', source: 'جمعية السكري الأمريكية' },
    { tip: 'تجنب الأطعمة المصنعة والمشروبات السكرية واختر الأطعمة الطبيعية بدلاً منها.', source: 'منظمة الصحة العالمية' },
    { tip: 'قم بفحص قدميك يومياً للبحث عن أي جروح أو تقرحات، خاصة إذا كان لديك اعتلال عصبي.', source: 'الجمعية السعودية للسكري' },
    { tip: 'تحدث مع طبيبك بانتظام عن خطة العلاج الخاصة بك وأي تغييرات تلاحظها.', source: 'جمعية السكري الأمريكية' },
    { tip: 'تعلم قراءة الملصقات الغذائية لمعرفة كمية الكربوهيدرات في الأطعمة.', source: 'الجمعية السعودية للسكري' },
    { tip: 'احتفظ بمجموعة إسعافات أولية للسكري معك دائماً، خاصة عند السفر.', source: 'منظمة الصحة العالمية' }
  ];

  // Select a tip based on the day of the year (so it changes daily)
  const today = new Date();
  const dayOfYear = Math.floor((today - new Date(today.getFullYear(), 0, 0)) / 1000 / 60 / 60 / 24);
  const selectedTip = tips[dayOfYear % tips.length];

  res.json(selectedTip);
});

// Achievements endpoint
app.get('/api/patient/achievements', (req, res) => {
  const { patientEmail } = req.query || {};
  if (!patientEmail) {
    return res.json([]);
  }

  // Reload data
  const logbook = getPatientLogbook(patientEmail);
  const patientLogs = getPatientLogs(patientEmail);

  const achievements = [];

  // Check for various achievements
  const totalMeals = patientLogs.meals?.length || 0;
  const totalInsulin = patientLogs.insulin?.length || 0;
  const totalActivity = patientLogs.activity?.length || 0;
  const totalGlucoseReadings = logbook.bloodSugar?.length || 0;
  const totalMoods = logbook.moods?.length || 0;

  if (totalMeals >= 10) {
    achievements.push({
      icon: '🍽️',
      title: 'متابع الوجبات',
      description: 'سجلت 10 وجبات أو أكثر'
    });
  }

  if (totalMeals >= 50) {
    achievements.push({
      icon: '👨‍🍳',
      title: 'خبير التغذية',
      description: 'سجلت 50 وجبة أو أكثر'
    });
  }

  if (totalActivity >= 7) {
    achievements.push({
      icon: '🏃',
      title: 'نشط أسبوعياً',
      description: 'مارست التمارين 7 مرات أو أكثر'
    });
  }

  if (totalGlucoseReadings >= 10) {
    achievements.push({
      icon: '📊',
      title: 'مراقب منتظم',
      description: 'قمت بقياس السكر 10 مرات أو أكثر'
    });
  }

  if (totalMoods >= 7) {
    achievements.push({
      icon: '💭',
      title: 'واعي بمزاجك',
      description: 'تابعت مزاجك 7 أيام أو أكثر'
    });
  }

  // Check for consistency (7 days in a row)
  const recentMeals = patientLogs.meals?.slice(-7) || [];
  if (recentMeals.length === 7) {
    const days = new Set(recentMeals.map(m => new Date(m.ts).toDateString()));
    if (days.size === 7) {
      achievements.push({
        icon: '🔥',
        title: 'متابع يومي',
        description: 'سجلت وجباتك لمدة 7 أيام متتالية'
      });
    }
  }

  res.json(achievements);
});

// Appointments endpoints
let appointmentsByEmail = readData('appointments') || {};

function getPatientAppointments(patientEmail) {
  if (!appointmentsByEmail[patientEmail]) {
    appointmentsByEmail[patientEmail] = [];
  }
  return appointmentsByEmail[patientEmail];
}

function saveAppointments() {
  writeData('appointments', appointmentsByEmail);
}

app.get('/api/patient/appointments', (req, res) => {
  const { patientEmail } = req.query || {};
  if (!patientEmail) {
    return res.json([]);
  }
  const appointments = getPatientAppointments(patientEmail);
  // Sort by date (upcoming first)
  appointments.sort((a, b) => new Date(a.date) - new Date(b.date));
  res.json(appointments);
});

app.post('/api/patient/appointments', (req, res) => {
  const { title, type, date, time, location, notes, patientEmail } = req.body || {};
  if (!title || !type || !date || !time || !patientEmail) {
    return res.status(400).json({ error: 'Missing required fields' });
  }
  const appointments = getPatientAppointments(patientEmail);
  const appointment = {
    id: nextId++,
    title,
    type,
    date,
    time,
    location: location || '',
    notes: notes || '',
    patientEmail,
    ts: new Date().toISOString()
  };
  appointments.push(appointment);
  saveAppointments();
  res.status(201).json(appointment);
});

// Advanced glucose analysis endpoint
app.get('/api/patient/glucose/analysis', (req, res) => {
  const { patientEmail } = req.query || {};
  if (!patientEmail) {
    return res.json(null);
  }

  const logbook = getPatientLogbook(patientEmail);
  const glucoseReadings = logbook.bloodSugar || [];

  if (glucoseReadings.length === 0) {
    return res.json(null);
  }

  // Get readings from last 30 days
  const thirtyDaysAgo = new Date();
  thirtyDaysAgo.setDate(thirtyDaysAgo.getDate() - 30);
  const recentReadings = glucoseReadings
    .filter(g => new Date(g.ts || g.time) >= thirtyDaysAgo)
    .map(g => ({ value: g.value, ts: g.ts || g.time }));

  if (recentReadings.length === 0) {
    return res.json(null);
  }

  const values = recentReadings.map(r => r.value);
  const max = Math.max(...values);
  const min = Math.min(...values);
  const avg = values.reduce((a, b) => a + b, 0) / values.length;

  // Calculate variance
  const variance = values.reduce((sum, val) => sum + Math.pow(val - avg, 2), 0) / values.length;
  const stdDev = Math.sqrt(variance);

  // Find max and min times
  const maxReading = recentReadings.find(r => r.value === max);
  const minReading = recentReadings.find(r => r.value === min);

  // Calculate time in range (70-180 mg/dL)
  const inRange = values.filter(v => v >= 70 && v <= 180).length;
  const timeInRange = (inRange / values.length) * 100;

  res.json({
    dailyAvg: avg,
    max,
    min,
    maxTime: maxReading?.ts,
    minTime: minReading?.ts,
    variance: stdDev,
    timeInRange: timeInRange.toFixed(1),
    totalReadings: recentReadings.length,
    aboveRange: values.filter(v => v > 180).length,
    belowRange: values.filter(v => v < 70).length
  });
});

// Medications endpoints
let medicationsByEmail = readData('medications') || {};

function getPatientMedications(patientEmail) {
  if (!medicationsByEmail[patientEmail]) {
    medicationsByEmail[patientEmail] = [];
  }
  return medicationsByEmail[patientEmail];
}

function saveMedications() {
  writeData('medications', medicationsByEmail);
}

app.get('/api/patient/medications', (req, res) => {
  // Reload medications to get latest data
  medicationsByEmail = readData('medications') || {};
  if (typeof medicationsByEmail !== 'object' || Array.isArray(medicationsByEmail)) {
    medicationsByEmail = {};
  }

  let { patientEmail } = req.query || {};
  if (!patientEmail) {
    return res.json([]);
  }
  patientEmail = String(patientEmail).toLowerCase().trim();
  const medications = getPatientMedications(patientEmail);
  // Sort by time
  medications.sort((a, b) => a.time.localeCompare(b.time));
  res.json(medications);
});

app.post('/api/patient/medications', (req, res) => {
  try {
    let { name, dose, time, frequency, patientEmail } = req.body || {};
    if (!name || !time || !patientEmail) {
      return res.status(400).json({ error: 'Missing required fields' });
    }
    name = String(name).trim();
    dose = (dose ? String(dose) : '').trim();
    frequency = (frequency ? String(frequency) : 'يومياً').trim();
    patientEmail = String(patientEmail).toLowerCase().trim();

    // Normalize time to HH:MM
    try {
      if (/^\d{1,2}:\d{2}$/.test(time)) {
        const [h, m] = time.split(':');
        const hh = String(Math.max(0, Math.min(23, Number(h)))).padStart(2, '0');
        const mm = String(Math.max(0, Math.min(59, Number(m)))).padStart(2, '0');
        time = `${hh}:${mm}`;
      } else {
        // Fallback to current HH:MM if invalid format
        const now = new Date();
        const hh = String(now.getHours()).padStart(2, '0');
        const mm = String(now.getMinutes()).padStart(2, '0');
        time = `${hh}:${mm}`;
      }
    } catch (_) { }
    // Reload medications to get latest data
    medicationsByEmail = readData('medications') || {};
    if (typeof medicationsByEmail !== 'object' || Array.isArray(medicationsByEmail)) {
      medicationsByEmail = {};
    }
    const medications = getPatientMedications(patientEmail);
    const medication = {
      id: nextId++,
      name,
      dose: dose || '',
      time,
      frequency: frequency || 'يومياً',
      patientEmail,
      ts: new Date().toISOString()
    };
    medications.push(medication);
    saveMedications();
    res.status(201).json(medication);
  } catch (error) {
    console.error('Error in /api/patient/medications POST:', error);
    res.status(500).json({ error: 'Internal server error', details: String(error?.message || error) });
  }
});

app.delete('/api/patient/medications/:id', (req, res) => {
  // Reload medications to get latest data
  medicationsByEmail = readData('medications') || {};

  const { id } = req.params;
  let { patientEmail } = req.query || req.body?.patientEmail || {};
  if (!patientEmail) {
    return res.status(400).json({ error: 'Missing patientEmail' });
  }
  patientEmail = String(patientEmail).toLowerCase().trim();
  const medications = getPatientMedications(patientEmail);
  const index = medications.findIndex(m => m.id === Number(id));
  if (index === -1) {
    return res.status(404).json({ error: 'Medication not found' });
  }
  medications.splice(index, 1);
  saveMedications();
  res.json({ message: 'Medication deleted' });
});

// Weekly and monthly statistics
app.get('/api/patient/stats/weekly', (req, res) => {
  const { patientEmail } = req.query || {};
  if (!patientEmail) {
    return res.json(null);
  }

  const logs = getPatientLogs(patientEmail);
  const logbook = getPatientLogbook(patientEmail);

  // Get data from last 7 days
  const sevenDaysAgo = new Date();
  sevenDaysAgo.setDate(sevenDaysAgo.getDate() - 7);

  const recentMeals = (logs.meals || []).filter(m => new Date(m.ts) >= sevenDaysAgo);
  const recentActivity = (logs.activity || []).filter(a => new Date(a.ts) >= sevenDaysAgo);
  const recentGlucose = (logbook.bloodSugar || []).filter(g => new Date(g.ts || g.time) >= sevenDaysAgo);

  const totalActivity = recentActivity.reduce((sum, a) => sum + (a.minutes || 0), 0);
  const avgGlucose = recentGlucose.length > 0
    ? recentGlucose.reduce((sum, g) => sum + g.value, 0) / recentGlucose.length
    : null;

  // Calculate adherence (days with at least one meal logged)
  const mealDays = new Set(recentMeals.map(m => new Date(m.ts).toDateString()));
  const adherenceRate = mealDays.size / 7;

  res.json({
    avgGlucose,
    totalMeals: recentMeals.length,
    totalActivity,
    adherenceRate,
    daysLogged: mealDays.size
  });
});

app.get('/api/patient/stats/monthly', (req, res) => {
  const { patientEmail } = req.query || {};
  if (!patientEmail) {
    return res.json(null);
  }

  const logs = getPatientLogs(patientEmail);
  const logbook = getPatientLogbook(patientEmail);

  // Get data from last 30 days
  const thirtyDaysAgo = new Date();
  thirtyDaysAgo.setDate(thirtyDaysAgo.getDate() - 30);

  const recentGlucose = (logbook.bloodSugar || []).filter(g => new Date(g.ts || g.time) >= thirtyDaysAgo);
  const recentActivity = (logs.activity || []).filter(a => new Date(a.ts) >= thirtyDaysAgo);

  const avgGlucose = recentGlucose.length > 0
    ? recentGlucose.reduce((sum, g) => sum + g.value, 0) / recentGlucose.length
    : null;

  // Calculate active days (days with activity logged)
  const activityDays = new Set(recentActivity.map(a => new Date(a.ts).toDateString()));

  // Calculate improvement (compare first half to second half of month)
  const midPoint = new Date(thirtyDaysAgo.getTime() + (30 * 24 * 60 * 60 * 1000) / 2);
  const firstHalf = recentGlucose.filter(g => new Date(g.ts || g.time) < midPoint);
  const secondHalf = recentGlucose.filter(g => new Date(g.ts || g.time) >= midPoint);

  const firstHalfAvg = firstHalf.length > 0 ? firstHalf.reduce((sum, g) => sum + g.value, 0) / firstHalf.length : null;
  const secondHalfAvg = secondHalf.length > 0 ? secondHalf.reduce((sum, g) => sum + g.value, 0) / secondHalf.length : null;

  const improvement = firstHalfAvg && secondHalfAvg ? ((firstHalfAvg - secondHalfAvg) / firstHalfAvg) * 100 : 0;

  res.json({
    avgGlucose,
    activeDays: activityDays.size,
    improvement,
    bestWeek: 'الأسبوع 3' // Simplified for now
  });
});

// Mood-Glucose correlation analysis
app.get('/api/patient/analysis/mood-glucose', (req, res) => {
  const { patientEmail } = req.query || {};
  if (!patientEmail) {
    return res.json(null);
  }

  const logbook = getPatientLogbook(patientEmail);
  const moods = logbook.moods || [];
  const glucoseReadings = logbook.bloodSugar || [];

  if (moods.length < 5 || glucoseReadings.length < 10) {
    return res.json({ hasData: false });
  }

  // Get data from last 30 days
  const thirtyDaysAgo = new Date();
  thirtyDaysAgo.setDate(thirtyDaysAgo.getDate() - 30);

  const recentMoods = moods.filter(m => new Date(m.ts) >= thirtyDaysAgo);
  const recentGlucose = glucoseReadings.filter(g => new Date(g.ts || g.time) >= thirtyDaysAgo);

  // Match moods with glucose readings on the same day
  const moodGlucoseMap = {};
  const moodLabels = { 'ممتاز': 5, 'جيد': 4, 'عادي': 3, 'سيء': 2, 'سيء جداً': 1 };

  recentMoods.forEach(mood => {
    const moodDate = new Date(mood.ts).toDateString();
    const sameDayGlucose = recentGlucose.filter(g => {
      const glucoseDate = new Date(g.ts || g.time).toDateString();
      return glucoseDate === moodDate;
    });

    if (sameDayGlucose.length > 0) {
      const avgGlucose = sameDayGlucose.reduce((sum, g) => sum + g.value, 0) / sameDayGlucose.length;
      if (!moodGlucoseMap[mood.mood]) {
        moodGlucoseMap[mood.mood] = [];
      }
      moodGlucoseMap[mood.mood].push(avgGlucose);
    }
  });

  // Calculate averages for each mood
  const moodAverages = {};
  Object.keys(moodGlucoseMap).forEach(mood => {
    moodAverages[mood] = moodGlucoseMap[mood].reduce((sum, val) => sum + val, 0) / moodGlucoseMap[mood].length;
  });

  // Generate insight
  let insight = 'البيانات تُظهر أن هناك ارتباط بين مزاجك ومستويات السكر في الدم. ';
  if (Object.keys(moodAverages).length >= 3) {
    const sortedMoods = Object.entries(moodAverages).sort((a, b) => a[1] - b[1]);
    insight += `عندما يكون مزاجك ${sortedMoods[0][0]}، يكون متوسط السكر ${sortedMoods[0][1].toFixed(0)} mg/dL، بينما عندما يكون ${sortedMoods[sortedMoods.length - 1][0]}، يكون المتوسط ${sortedMoods[sortedMoods.length - 1][1].toFixed(0)} mg/dL.`;
  } else {
    insight += 'تابع تسجيل المزاج وقراءات السكر لمزيد من التحليل.';
  }

  res.json({
    hasData: true,
    moodAverages,
    insight,
    totalMatchingDays: Object.values(moodGlucoseMap).reduce((sum, arr) => sum + arr.length, 0)
  });
});

// Export data to CSV
app.get('/api/patient/export/csv', (req, res) => {
  const { patientEmail, range = '7d' } = req.query || {};
  if (!patientEmail) {
    return res.status(400).json({ error: 'Missing patientEmail' });
  }

  const logbook = getPatientLogbook(patientEmail);
  const logs = getPatientLogs(patientEmail);

  // Calculate date range
  const now = new Date();
  let cutoffDate;
  if (range === '30d') {
    cutoffDate = new Date(now.getTime() - 30 * 24 * 60 * 60 * 1000);
  } else if (range === '24h') {
    cutoffDate = new Date(now.getTime() - 24 * 60 * 60 * 1000);
  } else {
    cutoffDate = new Date(now.getTime() - 7 * 24 * 60 * 60 * 1000);
  }

  // Filter glucose readings
  const glucoseReadings = (logbook.bloodSugar || []).filter(g => {
    const readingDate = new Date(g.ts || g.time);
    return readingDate >= cutoffDate;
  });

  // Filter logs
  const meals = (logs.meals || []).filter(m => new Date(m.ts) >= cutoffDate);
  const insulin = (logs.insulin || []).filter(i => new Date(i.ts) >= cutoffDate);
  const activity = (logs.activity || []).filter(a => new Date(a.ts) >= cutoffDate);

  // Build CSV content
  let csv = 'BOM\uFEFF'; // UTF-8 BOM for Excel
  csv += 'التاريخ,الوقت,النوع,القيمة,الوحدة,الملاحظات\n';

  // Add glucose readings
  glucoseReadings.forEach(g => {
    const date = new Date(g.ts || g.time);
    csv += `${date.toLocaleDateString('ar-SA')},${date.toLocaleTimeString('ar-SA')},سكر في الدم,${g.value},mg/dL,\n`;
  });

  // Add meals
  meals.forEach(m => {
    const date = new Date(m.ts);
    csv += `${date.toLocaleDateString('ar-SA')},${date.toLocaleTimeString('ar-SA')},وجبة,${m.carbs},جرام,${m.note || ''}\n`;
  });

  // Add insulin
  insulin.forEach(i => {
    const date = new Date(i.ts);
    csv += `${date.toLocaleDateString('ar-SA')},${date.toLocaleTimeString('ar-SA')},أنسولين,${i.units},وحدة,${i.type || ''}\n`;
  });

  // Add activity
  activity.forEach(a => {
    const date = new Date(a.ts);
    csv += `${date.toLocaleDateString('ar-SA')},${date.toLocaleTimeString('ar-SA')},نشاط,${a.minutes},دقيقة,${a.kind || ''}\n`;
  });

  res.setHeader('Content-Type', 'text/csv; charset=utf-8');
  res.setHeader('Content-Disposition', `attachment; filename="sugar_data_${range}.csv"`);
  res.send(csv);
});

// Generate PDF report
app.get('/api/patient/report/pdf', (req, res) => {
  const { patientEmail, range = '7d' } = req.query || {};
  if (!patientEmail) {
    return res.status(400).json({ error: 'Missing patientEmail' });
  }

  const logbook = getPatientLogbook(patientEmail);
  const logs = getPatientLogs(patientEmail);
  const allUsers = readData('users');
  const user = allUsers.find(u => u.email.toLowerCase() === patientEmail.toLowerCase());

  // Calculate date range
  const now = new Date();
  let cutoffDate;
  if (range === '30d') {
    cutoffDate = new Date(now.getTime() - 30 * 24 * 60 * 60 * 1000);
  } else if (range === '24h') {
    cutoffDate = new Date(now.getTime() - 24 * 60 * 60 * 1000);
  } else {
    cutoffDate = new Date(now.getTime() - 7 * 24 * 60 * 60 * 1000);
  }

  // Filter data
  const glucoseReadings = (logbook.bloodSugar || []).filter(g => {
    const readingDate = new Date(g.ts || g.time);
    return readingDate >= cutoffDate;
  });

  const meals = (logs.meals || []).filter(m => new Date(m.ts) >= cutoffDate);
  const insulin = (logs.insulin || []).filter(i => new Date(i.ts) >= cutoffDate);
  const activity = (logs.activity || []).filter(a => new Date(a.ts) >= cutoffDate);

  // Calculate statistics
  const avgGlucose = glucoseReadings.length > 0
    ? glucoseReadings.reduce((sum, g) => sum + g.value, 0) / glucoseReadings.length
    : 0;

  const totalCarbs = meals.reduce((sum, m) => sum + (m.carbs || 0), 0);
  const totalInsulin = insulin.reduce((sum, i) => sum + (i.units || 0), 0);
  const totalActivity = activity.reduce((sum, a) => sum + (a.minutes || 0), 0);

  // Generate simple HTML report (can be converted to PDF by frontend or backend)
  const htmlReport = `
<!DOCTYPE html>
<html dir="rtl" lang="ar">
<head>
  <meta charset="UTF-8">
  <title>تقرير السكري</title>
  <style>
    body { font-family: Arial, sans-serif; padding: 20px; direction: rtl; }
    h1 { color: #646cff; }
    table { width: 100%; border-collapse: collapse; margin: 20px 0; }
    th, td { border: 1px solid #ddd; padding: 8px; text-align: right; }
    th { background-color: #646cff; color: white; }
    .stats { display: grid; grid-template-columns: repeat(4, 1fr); gap: 20px; margin: 20px 0; }
    .stat-box { padding: 15px; background: #f5f5f5; border-radius: 8px; text-align: center; }
    .stat-value { font-size: 24px; font-weight: bold; color: #646cff; }
  </style>
</head>
<body>
  <h1>تقرير السكري - ${range === '7d' ? 'آخر 7 أيام' : range === '30d' ? 'آخر 30 يوم' : 'آخر 24 ساعة'}</h1>
  <p><strong>المريض:</strong> ${user?.name || patientEmail}</p>
  <p><strong>تاريخ التقرير:</strong> ${new Date().toLocaleDateString('ar-SA')}</p>
  
  <div class="stats">
    <div class="stat-box">
      <div>متوسط السكر</div>
      <div class="stat-value">${avgGlucose.toFixed(0)} mg/dL</div>
    </div>
    <div class="stat-box">
      <div>إجمالي الوجبات</div>
      <div class="stat-value">${meals.length}</div>
    </div>
    <div class="stat-box">
      <div>إجمالي الأنسولين</div>
      <div class="stat-value">${totalInsulin.toFixed(1)} وحدة</div>
    </div>
    <div class="stat-box">
      <div>إجمالي النشاط</div>
      <div class="stat-value">${totalActivity} دقيقة</div>
    </div>
  </div>
  
  <h2>قراءات السكر</h2>
  <table>
    <tr>
      <th>التاريخ</th>
      <th>الوقت</th>
      <th>القيمة (mg/dL)</th>
    </tr>
    ${glucoseReadings.slice(0, 50).map(g => {
    const date = new Date(g.ts || g.time);
    return `<tr>
        <td>${date.toLocaleDateString('ar-SA')}</td>
        <td>${date.toLocaleTimeString('ar-SA')}</td>
        <td>${g.value}</td>
      </tr>`;
  }).join('')}
  </table>
  
  <h2>الوجبات</h2>
  <table>
    <tr>
      <th>التاريخ</th>
      <th>الوقت</th>
      <th>الكربوهيدرات (جم)</th>
      <th>ملاحظات</th>
    </tr>
    ${meals.slice(0, 50).map(m => {
    const date = new Date(m.ts);
    return `<tr>
        <td>${date.toLocaleDateString('ar-SA')}</td>
        <td>${date.toLocaleTimeString('ar-SA')}</td>
        <td>${m.carbs}</td>
        <td>${m.note || ''}</td>
      </tr>`;
  }).join('')}
  </table>
</body>
</html>
  `;

  // For now, return HTML. In production, you'd use a library like pdfkit or puppeteer to generate actual PDF
  res.setHeader('Content-Type', 'text/html; charset=utf-8');
  res.setHeader('Content-Disposition', `attachment; filename="report_${range}.html"`);
  res.send(htmlReport);
});

// File upload endpoint
app.post('/api/upload', upload.single('file'), (req, res) => {
  try {
    if (!req.file) {
      return res.status(400).json({ error: 'No file uploaded' });
    }
    const fileUrl = `/uploads/${req.file.filename}`;
    res.json({
      url: fileUrl,
      filename: req.file.filename,
      originalName: req.file.originalname,
      size: req.file.size
    });
  } catch (error) {
    console.error('Upload error:', error);
    return res.status(500).json({ error: 'Internal server error', details: error.message });
  }
});

// Update user profile image
app.put('/api/user/profile-image', (req, res) => {
  try {
    // Reload users from file to ensure we have the latest data
    users = readData('users');

    const { email, profileImage } = req.body || {};
    if (!email) {
      return res.status(400).json({ error: 'Email is required' });
    }

    const user = users.find(u => u.email.toLowerCase() === email.toLowerCase());
    if (!user) {
      return res.status(404).json({ error: 'User not found' });
    }

    // Update profile image
    user.profileImage = profileImage || null;

    // Save users to file
    writeData('users', users);

    // Return updated user (without password)
    const userSafe = {
      email: user.email,
      name: user.name,
      role: user.role,
      profileComplete: user.profileComplete || false,
      profileImage: user.profileImage || null
    };

    res.json({
      message: 'Profile image updated successfully',
      user: userSafe
    });
  } catch (error) {
    console.error('Profile image update error:', error);
    return res.status(500).json({ error: 'Internal server error', details: error.message });
  }
});

// ================= User Settings API =================
// User settings storage (in-memory, demo). In production use a DB
let userSettings = readData('userSettings') || {};

// Default settings for each role
const defaultSettings = {
  patient: {
    notifications: {
      email: true,
      push: true,
      reminders: true,
      highGlucose: true,
      lowGlucose: true,
      medicationReminders: true,
      appointmentReminders: true
    },
    privacy: {
      shareData: false,
      supporterMode: false
    },
    health: {
      glucoseTargetRange: { min: 70, max: 180 },
      hba1cTarget: 7.0,
      autoLogInsulin: false,
      autoLogMeals: false
    },
    goals: {
      dailyCarbs: 150,
      dailyInsulin: 4,
      dailyActivity: 30,
      weeklySteps: 10000
    },
    interface: {
      language: 'ar',
      theme: 'light'
    },
    emergency: {
      contacts: []
    }
  },
  doctor: {
    notifications: {
      email: true,
      push: true,
      newPatientAlerts: true,
      criticalGlucoseAlerts: true,
      appointmentReminders: true,
      reportReady: true
    },
    work: {
      workingHours: { start: '09:00', end: '17:00' },
      workingDays: ['sunday', 'monday', 'tuesday', 'wednesday', 'thursday'],
      autoAcceptPatients: false,
      maxPatientsPerDay: 20
    },
    clinical: {
      defaultGlucoseUnit: 'mg/dL',
      showAdvancedMetrics: true,
      autoGenerateReports: false
    },
    interface: {
      language: 'ar',
      theme: 'light',
      dashboardLayout: 'default'
    }
  },
  nutritionist: {
    notifications: {
      email: true,
      push: true,
      newPatientAlerts: true,
      mealPlanReminders: true,
      appointmentReminders: true
    },
    work: {
      workingHours: { start: '09:00', end: '17:00' },
      workingDays: ['sunday', 'monday', 'tuesday', 'wednesday', 'thursday'],
      autoAcceptPatients: false,
      maxPatientsPerDay: 15
    },
    dietary: {
      defaultCarbsUnit: 'g',
      mealPlanTemplates: [],
      autoSuggestMeals: true,
      trackNutritionGoals: true
    },
    interface: {
      language: 'ar',
      theme: 'light',
      dashboardLayout: 'default'
    }
  },
  coach: {
    notifications: {
      email: true,
      push: true,
      newPatientAlerts: true,
      exercisePlanReminders: true,
      appointmentReminders: true,
      activityGoalAlerts: true
    },
    work: {
      workingHours: { start: '09:00', end: '17:00' },
      workingDays: ['sunday', 'monday', 'tuesday', 'wednesday', 'thursday'],
      autoAcceptPatients: false,
      maxPatientsPerDay: 20
    },
    fitness: {
      defaultActivityUnit: 'minutes',
      exercisePlanTemplates: [],
      autoSuggestExercises: true,
      trackActivityGoals: true,
      preferredActivityTypes: ['walk', 'run', 'swim', 'cycle']
    },
    interface: {
      language: 'ar',
      theme: 'light',
      dashboardLayout: 'default'
    }
  },
  admin: {
    notifications: {
      email: true,
      push: true,
      systemAlerts: true,
      userRegistrationAlerts: true,
      securityAlerts: true,
      maintenanceAlerts: true
    },
    system: {
      allowRegistration: true,
      maintenanceMode: false,
      auditLogging: true,
      dataRetentionDays: 365,
      maxFileUploadSize: 10
    },
    security: {
      requireStrongPasswords: true,
      sessionTimeout: 30,
      enable2FA: false,
      ipWhitelist: []
    },
    interface: {
      language: 'ar',
      theme: 'light',
      dashboardLayout: 'default'
    }
  }
};

// Get user settings
app.get('/api/user/settings', (req, res) => {
  try {
    const { email } = req.query || {};
    if (!email) {
      return res.status(400).json({ error: 'Email is required' });
    }

    // Reload users to get role
    users = readData('users');
    const user = users.find(u => u.email.toLowerCase() === email.toLowerCase());
    if (!user) {
      return res.status(404).json({ error: 'User not found' });
    }

    // Reload userSettings from file to ensure we have latest data
    userSettings = readData('userSettings') || {};

    // Get settings for this user or return defaults
    const userSettingsKey = email.toLowerCase();
    const settings = userSettings[userSettingsKey] || defaultSettings[user.role] || {};

    // Merge with defaults to ensure all fields exist
    const defaultForRole = defaultSettings[user.role] || {};
    const mergedSettings = {
      ...defaultForRole,
      ...settings
    };

    res.json(mergedSettings);
  } catch (error) {
    console.error('Error getting user settings:', error);
    res.status(500).json({ error: 'Internal server error' });
  }
});

// Update user settings
app.put('/api/user/settings', (req, res) => {
  try {
    const { email, settings: newSettings } = req.body || {};
    if (!email) {
      return res.status(400).json({ error: 'Email is required' });
    }

    if (!newSettings || typeof newSettings !== 'object') {
      return res.status(400).json({ error: 'Settings object is required' });
    }

    // Reload users to get role
    users = readData('users');
    const user = users.find(u => u.email.toLowerCase() === email.toLowerCase());
    if (!user) {
      return res.status(404).json({ error: 'User not found' });
    }

    // Reload userSettings from file to ensure we have latest data
    userSettings = readData('userSettings') || {};

    // Get current settings or defaults
    const userSettingsKey = email.toLowerCase();
    const currentSettings = userSettings[userSettingsKey] || defaultSettings[user.role] || {};

    // Merge new settings with current
    const updatedSettings = {
      ...currentSettings,
      ...newSettings
    };

    // Validate settings structure (optional, but good practice)
    const defaultForRole = defaultSettings[user.role] || {};
    const validatedSettings = {};
    for (const key in defaultForRole) {
      if (updatedSettings[key] !== undefined) {
        validatedSettings[key] = {
          ...defaultForRole[key],
          ...updatedSettings[key]
        };
      } else {
        validatedSettings[key] = defaultForRole[key];
      }
    }

    // Save settings
    userSettings[userSettingsKey] = validatedSettings;
    writeData('userSettings', userSettings);

    res.json({
      message: 'Settings updated successfully',
      settings: validatedSettings
    });
  } catch (error) {
    console.error('Error updating user settings:', error);
    res.status(500).json({ error: 'Internal server error' });
  }
});

// Admin overview endpoint
app.get('/api/admin/overview', (_req, res) => {
  try {
    users = readData('users');
    patientAssignments = readData('patientAssignments');
    const stats = {
      totalUsers: users.length,
      totalPatients: users.filter(u => u.role === 'patient').length,
      totalDoctors: users.filter(u => u.role === 'doctor').length,
      totalNutritionists: users.filter(u => u.role === 'nutritionist').length,
      totalCoaches: users.filter(u => u.role === 'coach').length,
      totalAssignments: patientAssignments.length
    };
    res.json(stats);
  } catch (error) {
    console.error('Error in /api/admin/overview:', error);
    res.status(500).json({ error: 'Internal server error' });
  }
});

// Doctor patients endpoint
app.get('/api/doctor/patients', (req, res) => {
  try {
    users = readData('users');
    patientAssignments = readData('patientAssignments');
    const { professionalEmail } = req.query || {};
    if (!professionalEmail) {
      return res.status(400).json({ error: 'Professional email is required' });
    }
    // Ensure patientAssignments is an array
    if (!Array.isArray(patientAssignments)) {
      patientAssignments = [];
    }
    // Ensure users is an array
    if (!Array.isArray(users)) {
      users = [];
    }
    const assignments = patientAssignments.filter(
      pa => pa.professionalEmail && pa.professionalEmail.toLowerCase() === professionalEmail.toLowerCase() &&
        pa.professionalRole === 'doctor' &&
        (pa.status === 'accepted' || !pa.status) // Accept both 'accepted' and undefined status for backward compatibility
    );
    // Normalize patient emails to lowercase for case-insensitive matching
    const patientEmails = assignments.map(a => a.patientEmail).filter(Boolean).map(e => String(e).toLowerCase());

    // Debug logging
    console.log(`Doctor ${professionalEmail}: Found ${assignments.length} assignments, ${patientEmails.length} unique patient emails`);

    const patients = users.filter(u => u && u.role === 'patient' && patientEmails.includes(String(u.email).toLowerCase()));

    // Debug logging
    console.log(`Doctor ${professionalEmail}: Found ${patients.length} patients out of ${users.filter(u => u && u.role === 'patient').length} total patients`);

    // Always return an array
    res.json(Array.isArray(patients) ? patients : []);
  } catch (error) {
    console.error('Error in /api/doctor/patients:', error);
    res.status(500).json({ error: 'Internal server error' });
  }
});

// Doctor sessions endpoints
let doctorSessions = readData('doctorSessions') || [];
app.get('/api/doctor/sessions', (req, res) => {
  try {
    doctorSessions = readData('doctorSessions') || [];
    const { professionalEmail } = req.query || {};
    if (!professionalEmail) {
      return res.status(400).json({ error: 'Professional email is required' });
    }
    const sessions = doctorSessions.filter(s => s.professionalEmail.toLowerCase() === professionalEmail.toLowerCase());
    res.json({ sessions });
  } catch (error) {
    console.error('Error in /api/doctor/sessions:', error);
    res.status(500).json({ error: 'Internal server error' });
  }
});

app.post('/api/doctor/sessions', (req, res) => {
  try {
    doctorSessions = readData('doctorSessions') || [];
    const { patientEmail, date, time, type, summary, professionalEmail } = req.body || {};
    if (!patientEmail || !date || !time || !type || !professionalEmail) {
      return res.status(400).json({ error: 'Missing required fields' });
    }
    const session = {
      id: Date.now().toString(),
      patientEmail,
      date,
      time,
      type,
      summary: summary || '',
      professionalEmail,
      ts: new Date().toISOString()
    };
    doctorSessions.push(session);
    writeData('doctorSessions', doctorSessions);
    res.status(201).json(session);
  } catch (error) {
    console.error('Error in /api/doctor/sessions POST:', error);
    res.status(500).json({ error: 'Internal server error' });
  }
});

// Doctor clinical files endpoints
let clinicalFiles = readData('clinicalFiles') || [];
app.get('/api/doctor/clinical-files', (req, res) => {
  try {
    clinicalFiles = readData('clinicalFiles') || [];
    const { professionalEmail } = req.query || {};
    if (!professionalEmail) {
      return res.status(400).json({ error: 'Professional email is required' });
    }
    const files = clinicalFiles.filter(f => f.professionalEmail.toLowerCase() === professionalEmail.toLowerCase());
    res.json({ files });
  } catch (error) {
    console.error('Error in /api/doctor/clinical-files:', error);
    res.status(500).json({ error: 'Internal server error' });
  }
});

app.post('/api/doctor/clinical-files', (req, res) => {
  try {
    clinicalFiles = readData('clinicalFiles') || [];
    const { patientEmail, title, category, notes, professionalEmail } = req.body || {};
    if (!patientEmail || !title || !category || !professionalEmail) {
      return res.status(400).json({ error: 'Missing required fields' });
    }
    const file = {
      id: Date.now().toString(),
      patientEmail,
      title,
      category,
      notes: notes || '',
      professionalEmail,
      ts: new Date().toISOString(),
      createdAt: new Date().toISOString()
    };
    clinicalFiles.push(file);
    writeData('clinicalFiles', clinicalFiles);
    res.status(201).json(file);
  } catch (error) {
    console.error('Error in /api/doctor/clinical-files POST:', error);
    res.status(500).json({ error: 'Internal server error' });
  }
});

// Nutritionist overview endpoint
app.get('/api/nutritionist/overview', (req, res) => {
  try {
    users = readData('users');
    patientAssignments = readData('patientAssignments');
    // dietPlans is defined in memory above, use it directly
    const { professionalEmail } = req.query || {};
    if (!professionalEmail) {
      return res.status(400).json({ error: 'Professional email is required' });
    }
    const assignments = patientAssignments.filter(
      pa => pa.professionalEmail.toLowerCase() === professionalEmail.toLowerCase() &&
        pa.professionalRole === 'nutritionist'
    );
    const plans = dietPlans.filter(p => p.professionalEmail?.toLowerCase() === professionalEmail.toLowerCase());
    res.json({
      totalPatients: assignments.length,
      totalPlans: plans.length,
      activePlans: plans.filter(p => !p.completed).length
    });
  } catch (error) {
    console.error('Error in /api/nutritionist/overview:', error);
    res.status(500).json({ error: 'Internal server error' });
  }
});

// Coach overview endpoint
app.get('/api/coach/overview', (req, res) => {
  try {
    users = readData('users');
    patientAssignments = readData('patientAssignments');
    // coachPrograms is defined in memory above, use it directly
    const { professionalEmail } = req.query || {};
    if (!professionalEmail) {
      return res.status(400).json({ error: 'Professional email is required' });
    }
    const assignments = patientAssignments.filter(
      pa => pa.professionalEmail.toLowerCase() === professionalEmail.toLowerCase() &&
        pa.professionalRole === 'coach'
    );
    const programs = coachPrograms.filter(p => p.professionalEmail?.toLowerCase() === professionalEmail.toLowerCase());
    res.json({
      totalPatients: assignments.length,
      totalPrograms: programs.length,
      activePrograms: programs.filter(p => !p.completed).length
    });
  } catch (error) {
    console.error('Error in /api/coach/overview:', error);
    res.status(500).json({ error: 'Internal server error' });
  }
});

// Nutritionist food database endpoints
let foodDatabase = readData('foodDatabase') || [];
app.get('/api/nutritionist/food-database', (req, res) => {
  try {
    foodDatabase = readData('foodDatabase') || [];
    const { professionalEmail } = req.query || {};
    if (!professionalEmail) {
      return res.status(400).json({ error: 'Professional email is required' });
    }
    const foods = foodDatabase.filter(f => f.professionalEmail.toLowerCase() === professionalEmail.toLowerCase());
    res.json({ foods });
  } catch (error) {
    console.error('Error in /api/nutritionist/food-database:', error);
    res.status(500).json({ error: 'Internal server error' });
  }
});

app.post('/api/nutritionist/food-database', (req, res) => {
  try {
    foodDatabase = readData('foodDatabase') || [];
    const { name, calories, carbs, protein, fat, serving, category, professionalEmail } = req.body || {};
    if (!name || calories === undefined || carbs === undefined || protein === undefined || fat === undefined || !professionalEmail) {
      return res.status(400).json({ error: 'Missing required fields' });
    }
    const food = {
      id: Date.now().toString(),
      name,
      calories,
      carbs,
      protein,
      fat,
      serving: serving || '100g',
      category: category || 'other',
      professionalEmail,
      ts: new Date().toISOString()
    };
    foodDatabase.push(food);
    writeData('foodDatabase', foodDatabase);
    res.status(201).json(food);
  } catch (error) {
    console.error('Error in /api/nutritionist/food-database POST:', error);
    res.status(500).json({ error: 'Internal server error' });
  }
});

// Nutritionist recommendations endpoints
let nutritionistRecommendations = readData('nutritionistRecommendations') || [];
app.get('/api/nutritionist/recommendations', (req, res) => {
  try {
    nutritionistRecommendations = readData('nutritionistRecommendations') || [];
    const { professionalEmail } = req.query || {};
    if (!professionalEmail) {
      return res.status(400).json({ error: 'Professional email is required' });
    }
    const recommendations = nutritionistRecommendations.filter(r => r.professionalEmail.toLowerCase() === professionalEmail.toLowerCase());
    res.json({ recommendations });
  } catch (error) {
    console.error('Error in /api/nutritionist/recommendations:', error);
    res.status(500).json({ error: 'Internal server error' });
  }
});

app.post('/api/nutritionist/recommendations', (req, res) => {
  try {
    nutritionistRecommendations = readData('nutritionistRecommendations') || [];
    const { patientEmail, title, text, category, professionalEmail } = req.body || {};
    if (!patientEmail || !title || !text || !category || !professionalEmail) {
      return res.status(400).json({ error: 'Missing required fields' });
    }
    const recommendation = {
      id: Date.now().toString(),
      patientEmail,
      title,
      text,
      category,
      professionalEmail,
      ts: new Date().toISOString(),
      createdAt: new Date().toISOString()
    };
    nutritionistRecommendations.push(recommendation);
    writeData('nutritionistRecommendations', nutritionistRecommendations);
    res.status(201).json(recommendation);
  } catch (error) {
    console.error('Error in /api/nutritionist/recommendations POST:', error);
    res.status(500).json({ error: 'Internal server error' });
  }
});

// Patient overview endpoint
app.get('/api/patient/overview', (req, res) => {
  try {
    const { patientEmail } = req.query || {};
    if (!patientEmail) {
      return res.status(400).json({ error: 'Patient email is required' });
    }

    const logbook = readData('logbook') || {};
    const patientLogbook = logbook[patientEmail] || { bloodSugar: [], meals: [], activity: [] };

    const bloodSugar = (patientLogbook.bloodSugar || []).map(bs => Number(bs.value)).filter(v => Number.isFinite(v));
    const glucoseAvg = bloodSugar.length > 0 ? Math.round(bloodSugar.reduce((a, b) => a + b, 0) / bloodSugar.length) : 0;

    const overview = {
      glucose: {
        avg: glucoseAvg,
        readings: bloodSugar.length
      },
      meals: (patientLogbook.meals || []).length,
      activitySessions: (patientLogbook.activity || []).length
    };

    res.json(overview);
  } catch (error) {
    console.error('Error in /api/patient/overview:', error);
    res.status(500).json({ error: 'Internal server error' });
  }
});

// Patient glucose endpoint
app.get('/api/patient/glucose', (req, res) => {
  try {
    const logbook = readData('logbook') || {};
    const { patientEmail, range } = req.query || {};
    if (!patientEmail) {
      return res.status(400).json({ error: 'Patient email is required' });
    }
    const patientLogbook = logbook[patientEmail] || { bloodSugar: [] };
    let bloodSugar = patientLogbook.bloodSugar || [];

    if (range === '7d') {
      const sevenDaysAgo = new Date();
      sevenDaysAgo.setDate(sevenDaysAgo.getDate() - 7);
      bloodSugar = bloodSugar.filter(bs => {
        const date = new Date(bs.ts || bs.time);
        return date >= sevenDaysAgo;
      });
    }

    const points = bloodSugar.map(bs => ({
      time: bs.ts || bs.time,
      value: bs.value
    })).sort((a, b) => new Date(a.time) - new Date(b.time));

    res.json({ unit: 'mg/dL', points });
  } catch (error) {
    console.error('Error in /api/patient/glucose:', error);
    res.status(500).json({ error: 'Internal server error' });
  }
});

// Patient health records endpoints
let healthRecords = readData('healthRecords') || {};
app.get('/api/patient/health-records', (req, res) => {
  try {
    healthRecords = readData('healthRecords') || {};
    const { patientEmail } = req.query || {};
    if (!patientEmail) {
      return res.status(400).json({ error: 'Patient email is required' });
    }
    const records = healthRecords[patientEmail] || [];
    res.json({ records });
  } catch (error) {
    console.error('Error in /api/patient/health-records:', error);
    res.status(500).json({ error: 'Internal server error' });
  }
});

app.post('/api/patient/health-records', (req, res) => {
  try {
    healthRecords = readData('healthRecords') || {};
    const { patientEmail, type, value, unit, notes, date } = req.body || {};
    if (!patientEmail || !type || !value || !unit) {
      return res.status(400).json({ error: 'Missing required fields' });
    }
    if (!healthRecords[patientEmail]) {
      healthRecords[patientEmail] = [];
    }
    const record = {
      id: Date.now().toString(),
      type,
      value: Number(value),
      unit,
      notes: notes || '',
      date: date || new Date().toISOString().split('T')[0],
      ts: new Date().toISOString()
    };
    healthRecords[patientEmail].push(record);
    writeData('healthRecords', healthRecords);
    res.status(201).json(record);
  } catch (error) {
    console.error('Error in /api/patient/health-records POST:', error);
    res.status(500).json({ error: 'Internal server error' });
  }
});

// Admin backup endpoint
app.post('/api/admin/backup', (_req, res) => {
  try {
    const dataDir = join(__dirname, '..', 'data');
    const backupDir = join(__dirname, '..', 'backups');
    if (!fs.existsSync(backupDir)) {
      fs.mkdirSync(backupDir, { recursive: true });
    }
    const timestamp = new Date().toISOString().replace(/[:.]/g, '-');
    const backupPath = join(backupDir, `backup-${timestamp}.json`);
    const allData = {
      users: readData('users'),
      notifications: readData('notifications'),
      patientAssignments: readData('patientAssignments'),
      patientLogs: readData('patientLogs'),
      rooms: readData('rooms'),
      logbook: readData('logbook'),
      timestamp: new Date().toISOString()
    };
    fs.writeFileSync(backupPath, JSON.stringify(allData, null, 2));
    res.json({ message: 'Backup created successfully', path: backupPath });
  } catch (error) {
    console.error('Error in /api/admin/backup:', error);
    res.status(500).json({ error: 'Internal server error' });
  }
});

// Admin restore endpoint
app.post('/api/admin/restore', (req, res) => {
  try {
    const { backupPath } = req.body || {};
    if (!backupPath) {
      return res.status(400).json({ error: 'Backup path is required' });
    }
    if (!fs.existsSync(backupPath)) {
      return res.status(404).json({ error: 'Backup file not found' });
    }
    const backupData = JSON.parse(fs.readFileSync(backupPath, 'utf8'));
    if (backupData.users) writeData('users', backupData.users);
    if (backupData.notifications) writeData('notifications', backupData.notifications);
    if (backupData.patientAssignments) writeData('patientAssignments', backupData.patientAssignments);
    if (backupData.patientLogs) writeData('patientLogs', backupData.patientLogs);
    if (backupData.rooms) writeData('rooms', backupData.rooms);
    if (backupData.logbook) writeData('logbook', backupData.logbook);
    res.json({ message: 'Backup restored successfully' });
  } catch (error) {
    console.error('Error in /api/admin/restore:', error);
    res.status(500).json({ error: 'Internal server error' });
  }
});

// Nutritionist reports endpoints
let nutritionistReports = readData('nutritionistReports') || [];
app.get('/api/nutritionist/reports', (req, res) => {
  try {
    nutritionistReports = readData('nutritionistReports') || [];
    const { professionalEmail } = req.query || {};
    if (!professionalEmail) {
      return res.status(400).json({ error: 'Professional email is required' });
    }
    const reports = nutritionistReports.filter(r => r.professionalEmail.toLowerCase() === professionalEmail.toLowerCase());
    res.json({ reports });
  } catch (error) {
    console.error('Error in /api/nutritionist/reports:', error);
    res.status(500).json({ error: 'Internal server error' });
  }
});

app.get('/api/nutritionist/reports/generate', (req, res) => {
  try {
    const { professionalEmail, patientEmail, type } = req.query || {};
    if (!professionalEmail || !patientEmail) {
      return res.status(400).json({ error: 'Missing required parameters' });
    }

    // Create a simple PDF report
    const doc = new PDFDocument();
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `attachment; filename=nutrition_report_${patientEmail}_${new Date().toISOString().split('T')[0]}.pdf`);

    doc.pipe(res);
    doc.fontSize(20).text('تقرير التغذية', { align: 'center' });
    doc.moveDown();
    doc.fontSize(14).text(`المريض: ${patientEmail}`, { align: 'right' });
    doc.text(`النوع: ${type || 'nutrition'}`, { align: 'right' });
    doc.text(`التاريخ: ${new Date().toLocaleDateString('ar-SA')}`, { align: 'right' });
    doc.moveDown();
    doc.fontSize(12).text('هذا تقرير غذائي تم إنشاؤه تلقائياً من النظام.', { align: 'right' });

    doc.end();

    // Save report record
    nutritionistReports = readData('nutritionistReports') || [];
    nutritionistReports.push({
      id: Date.now().toString(),
      professionalEmail,
      patientEmail,
      type: type || 'nutrition',
      createdAt: new Date().toISOString(),
      ts: new Date().toISOString()
    });
    writeData('nutritionistReports', nutritionistReports);
  } catch (error) {
    console.error('Error in /api/nutritionist/reports/generate:', error);
    res.status(500).json({ error: 'Internal server error' });
  }
});

// Coach reports endpoints
let coachReports = readData('coachReports') || [];
app.get('/api/coach/reports', (req, res) => {
  try {
    coachReports = readData('coachReports') || [];
    const { professionalEmail } = req.query || {};
    if (!professionalEmail) {
      return res.status(400).json({ error: 'Professional email is required' });
    }
    const reports = coachReports.filter(r => r.professionalEmail.toLowerCase() === professionalEmail.toLowerCase());
    res.json({ reports });
  } catch (error) {
    console.error('Error in /api/coach/reports:', error);
    res.status(500).json({ error: 'Internal server error' });
  }
});

app.get('/api/coach/reports/generate', (req, res) => {
  try {
    const { professionalEmail, patientEmail, type } = req.query || {};
    if (!professionalEmail || !patientEmail) {
      return res.status(400).json({ error: 'Missing required parameters' });
    }

    // Create a simple PDF report
    const doc = new PDFDocument();
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `attachment; filename=coach_report_${patientEmail}_${new Date().toISOString().split('T')[0]}.pdf`);

    doc.pipe(res);
    doc.fontSize(20).text('تقرير اللياقة البدنية', { align: 'center' });
    doc.moveDown();
    doc.fontSize(14).text(`المريض: ${patientEmail}`, { align: 'right' });
    doc.text(`النوع: ${type || 'fitness'}`, { align: 'right' });
    doc.text(`التاريخ: ${new Date().toLocaleDateString('ar-SA')}`, { align: 'right' });
    doc.moveDown();
    doc.fontSize(12).text('هذا تقرير لياقة بدنية تم إنشاؤه تلقائياً من النظام.', { align: 'right' });

    doc.end();

    // Save report record
    coachReports = readData('coachReports') || [];
    coachReports.push({
      id: Date.now().toString(),
      professionalEmail,
      patientEmail,
      type: type || 'fitness',
      createdAt: new Date().toISOString(),
      ts: new Date().toISOString()
    });
    writeData('coachReports', coachReports);
  } catch (error) {
    console.error('Error in /api/coach/reports/generate:', error);
    res.status(500).json({ error: 'Internal server error' });
  }
});

// Update coach statistics endpoint to return proper format
app.get('/api/coach/statistics', (req, res) => {
  const { professionalEmail, patientEmail, period } = req.query || {};

  if (!professionalEmail) {
    return res.status(400).json({ error: 'Missing professionalEmail' });
  }

  const assignedPatients = patientEmail
    ? [patientEmail.toLowerCase()]
    : getAssignedPatientEmails(professionalEmail);

  if (assignedPatients.length === 0) {
    return res.json({
      totalPatients: 0,
      totalPrograms: 0,
      totalSessions: 0,
      totalEvaluations: 0,
      activePatients: 0,
      monthlySessions: 0,
      monthlyPrograms: 0,
      monthlyEvaluations: 0,
      avgWeeklyActivity: 0,
      adherenceRate: 0,
      patientsGrowth: 0,
      programsGrowth: 0,
      sessionsGrowth: 0,
      evaluationsGrowth: 0
    });
  }

  // Calculate period
  const endDate = new Date();
  const startDate = new Date();
  const periodDays = period === 'month' ? 30 : period === 'year' ? 365 : 7;
  startDate.setDate(startDate.getDate() - periodDays);

  // Sessions statistics
  const allSessions = coachSessions.filter(s =>
    assignedPatients.includes(s.patientEmail.toLowerCase()) &&
    s.professionalEmail?.toLowerCase() === professionalEmail.toLowerCase()
  );
  const totalSessions = allSessions.length;
  const completedSessions = allSessions.filter(s => s.status === 'completed').length;

  // Evaluations statistics
  const allEvaluations = coachEvaluations.filter(e =>
    assignedPatients.includes(e.patientEmail.toLowerCase()) &&
    e.professionalEmail?.toLowerCase() === professionalEmail.toLowerCase()
  );
  const totalEvaluations = allEvaluations.length;

  // Programs statistics
  const allPrograms = coachPrograms.filter(p =>
    assignedPatients.includes(p.patientEmail.toLowerCase()) &&
    p.professionalEmail?.toLowerCase() === professionalEmail.toLowerCase()
  );
  const totalPrograms = allPrograms.length;

  // Monthly statistics
  const now = new Date();
  const thisMonth = new Date(now.getFullYear(), now.getMonth(), 1);
  const monthlySessions = allSessions.filter(s => new Date(s.date || s.ts) >= thisMonth).length;
  const monthlyPrograms = allPrograms.filter(p => new Date(p.ts || p.createdAt) >= thisMonth).length;
  const monthlyEvaluations = allEvaluations.filter(e => new Date(e.date || e.ts) >= thisMonth).length;

  // Average weekly activity
  const coachProgressData = coachProgress.filter(p =>
    assignedPatients.includes(p.patientEmail.toLowerCase()) &&
    new Date(p.date) >= startDate
  );
  const weeklyMinutes = [];
  for (let i = 0; i < Math.ceil(periodDays / 7); i++) {
    const weekStart = new Date(startDate);
    weekStart.setDate(weekStart.getDate() + (i * 7));
    const weekEnd = new Date(weekStart);
    weekEnd.setDate(weekEnd.getDate() + 7);
    const weekProgress = coachProgressData.filter(p => {
      const pDate = new Date(p.date);
      return pDate >= weekStart && pDate < weekEnd;
    });
    const weekMinutes = weekProgress.reduce((sum, p) => sum + (p.minutes || 0), 0);
    weeklyMinutes.push(weekMinutes);
  }
  const avgWeeklyActivity = weeklyMinutes.length > 0
    ? weeklyMinutes.reduce((sum, m) => sum + m, 0) / weeklyMinutes.length
    : 0;

  // Active patients (patients with active programs)
  const activePatients = assignedPatients.filter(patientEmail => {
    const patientPrograms = allPrograms.filter(p => p.patientEmail.toLowerCase() === patientEmail.toLowerCase());
    return patientPrograms.length > 0 && patientPrograms.some(p => !p.completed);
  }).length;

  // Adherence rate
  const totalTarget = allPrograms.reduce((sum, p) => sum + (p.weeklyTargetMinutes || 150), 0);
  const totalActual = coachProgressData.reduce((sum, p) => sum + (p.minutes || 0), 0);
  const adherenceRate = totalTarget > 0 ? Math.min(100, (totalActual / totalTarget) * 100) : 0;

  res.json({
    totalPatients: assignedPatients.length,
    totalPrograms,
    totalSessions,
    totalEvaluations,
    activePatients,
    monthlySessions,
    monthlyPrograms,
    monthlyEvaluations,
    avgWeeklyActivity: Math.round(avgWeeklyActivity),
    adherenceRate: Math.round(adherenceRate),
    patientsGrowth: 0,
    programsGrowth: 0,
    sessionsGrowth: 0,
    evaluationsGrowth: 0
  });
});

// Nutritionist statistics endpoint
app.get('/api/nutritionist/statistics', (req, res) => {
  try {
    users = readData('users');
    patientAssignments = readData('patientAssignments');
    // dietPlans is defined in memory above, use it directly
    nutritionistRecommendations = readData('nutritionistRecommendations') || [];
    const { professionalEmail } = req.query || {};
    if (!professionalEmail) {
      return res.status(400).json({ error: 'Professional email is required' });
    }

    const assignments = patientAssignments.filter(
      pa => pa.professionalEmail.toLowerCase() === professionalEmail.toLowerCase() &&
        pa.professionalRole === 'nutritionist'
    );

    const plans = dietPlans.filter(p => p.professionalEmail?.toLowerCase() === professionalEmail.toLowerCase());
    const recommendations = nutritionistRecommendations.filter(r => r.professionalEmail.toLowerCase() === professionalEmail.toLowerCase());

    // Calculate statistics
    const now = new Date();
    const thisMonth = new Date(now.getFullYear(), now.getMonth(), 1);
    const lastMonth = new Date(now.getFullYear(), now.getMonth() - 1, 1);

    const monthlyPlans = plans.filter(p => new Date(p.ts || p.createdAt) >= thisMonth).length;
    const monthlyRecommendations = recommendations.filter(r => new Date(r.ts || r.createdAt) >= thisMonth).length;

    // Calculate average carbs per meal
    const mealsData = plans.flatMap(p => (p.meals || []));
    const avgCarbs = mealsData.length > 0
      ? mealsData.reduce((sum, meal) => sum + (meal.carbs || 0), 0) / mealsData.length
      : 0;

    res.json({
      totalPatients: assignments.length,
      totalPlans: plans.length,
      totalRecommendations: recommendations.length,
      activePatients: assignments.filter(a => {
        const patientPlans = plans.filter(p => p.patientEmail.toLowerCase() === a.patientEmail.toLowerCase());
        return patientPlans.length > 0 && patientPlans.some(p => !p.completed);
      }).length,
      monthlyPlans,
      monthlyRecommendations,
      avgCarbsPerMeal: avgCarbs,
      adherenceRate: plans.length > 0 ? Math.round((plans.filter(p => p.completed).length / plans.length) * 100) : 0,
      patientsGrowth: 0,
      plansGrowth: 0,
      recommendationsGrowth: 0
    });
  } catch (error) {
    console.error('Error in /api/nutritionist/statistics:', error);
    res.status(500).json({ error: 'Internal server error' });
  }
});

app.listen(port, () => {
  // eslint-disable-next-line no-console
  console.log(`Backend listening on http://localhost:${port}`);
});


