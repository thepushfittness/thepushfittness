import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { initialData } from './seedData.js';
import { getSampleRosterData } from './sampleRoster.js';
import pg from 'pg';
const { Pool } = pg;

export const COLLECTIONS = [
  { key: 'users', table: 'users' },
  { key: 'clients', table: 'clients' },
  { key: 'workouts', table: 'workouts' },
  { key: 'programs', table: 'programs' },
  { key: 'sessions', table: 'sessions' },
  { key: 'payments', table: 'payments' },
  { key: 'checkins', table: 'checkins' },
  { key: 'messages', table: 'messages' },
  { key: 'workoutLogs', table: 'workout_logs' },
  { key: 'nutritionLogs', table: 'nutrition_logs' },
  { key: 'measurements', table: 'measurements' },
  { key: 'performanceMetrics', table: 'performance_metrics' },
  { key: 'progressPhotos', table: 'progress_photos' },
  { key: 'notes', table: 'notes' },
  { key: 'notifications', table: 'notifications' },
  { key: 'templates', table: 'templates' },
  { key: 'timelineEvents', table: 'timeline_events' }
];

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const DATA_DIR = path.join(__dirname, 'data');
const DB_FILE = path.join(DATA_DIR, 'db.json');

// Ensure data directory exists
if (!fs.existsSync(DATA_DIR)) {
  fs.mkdirSync(DATA_DIR, { recursive: true });
}

class Database {
  constructor() {
    this.data = null;
    this.pool = null;
    this._initPromise = null;
    this._syncPromise = null;
    this._pendingSync = false;
    this.loadFromFile();
  }

  loadFromFile() {
    try {
      if (fs.existsSync(DB_FILE)) {
        const raw = fs.readFileSync(DB_FILE, 'utf-8');
        this.data = JSON.parse(raw);
      } else {
        console.log('[Database] Initializing fresh database with demo seed data...');
        this.data = JSON.parse(JSON.stringify(initialData));
        this.saveToFile(false);
      }
    } catch (err) {
      console.error('[Database] Error initializing database from file, resetting to seed:', err);
      this.data = JSON.parse(JSON.stringify(initialData));
      this.saveToFile(false);
    }
    this.ensureCollections();
  }

  ensureCollections() {
    if (!this.data) this.data = {};
    for (const { key } of COLLECTIONS) {
      if (!Array.isArray(this.data[key])) {
        this.data[key] = [];
      }
    }
  }

  async init() {
    if (this._initPromise) return this._initPromise;
    this._initPromise = this._initInternal();
    return this._initPromise;
  }

  async _initInternal() {
    const databaseUrl = process.env.DATABASE_URL;
    if (!databaseUrl) {
      console.log('[Database] DATABASE_URL not set. Using local file storage (server/data/db.json).');
      return this.data;
    }

    try {
      console.log('[Database] DATABASE_URL detected. Connecting to PostgreSQL (Supabase) with SSL enabled...');
      this.pool = new Pool({
        connectionString: databaseUrl,
        ssl: { rejectUnauthorized: false }
      });

      const client = await this.pool.connect();
      try {
        console.log('[Database] Connected to PostgreSQL. Verifying tables...');
        // 1. Create tables if missing (id TEXT PRIMARY KEY, data JSONB NOT NULL)
        for (const { table } of COLLECTIONS) {
          await client.query(`
            CREATE TABLE IF NOT EXISTS "${table}" (
              id TEXT PRIMARY KEY,
              data JSONB NOT NULL
            );
          `);
        }

        // 2. Check if database is empty
        let totalRows = 0;
        for (const { table } of COLLECTIONS) {
          const res = await client.query(`SELECT COUNT(*)::int AS count FROM "${table}"`);
          totalRows += res.rows[0]?.count || 0;
        }

        if (totalRows === 0) {
          console.log('[Database] PostgreSQL database is empty. Seeding initial data...');
          let seedSource = initialData;
          try {
            if (fs.existsSync(DB_FILE)) {
              const raw = fs.readFileSync(DB_FILE, 'utf-8');
              const parsed = JSON.parse(raw);
              if (parsed && Array.isArray(parsed.users) && parsed.users.length > 0) {
                seedSource = parsed;
              }
            }
          } catch (e) {}

          for (const { key, table } of COLLECTIONS) {
            const items = Array.isArray(seedSource[key]) ? seedSource[key] : [];
            this.data[key] = [...items];
            for (const item of items) {
              const id = String(item.id || item._id);
              await client.query(
                `INSERT INTO "${table}" (id, data) VALUES ($1, $2) ON CONFLICT (id) DO UPDATE SET data = EXCLUDED.data`,
                [id, JSON.stringify(item)]
              );
            }
          }
          console.log('[Database] Successfully seeded PostgreSQL database.');
        } else {
          console.log('[Database] Loading collections from PostgreSQL...');
          for (const { key, table } of COLLECTIONS) {
            const res = await client.query(`SELECT id, data FROM "${table}"`);
            this.data[key] = res.rows.map(r => r.data);
          }
          console.log('[Database] Loaded data from PostgreSQL into memory.');
        }

        this.ensureCollections();
        this.saveToFile(false);
      } finally {
        client.release();
      }
    } catch (err) {
      console.error('[Database] Failed to connect to PostgreSQL, falling back to local file storage:', err.message);
      this.pool = null;
    }

    return this.data;
  }

  saveToFile(markUpdated = true) {
    try {
      if (markUpdated && this.data) {
        this.data.lastUpdatedAt = Date.now();
      }
      fs.writeFileSync(DB_FILE, JSON.stringify(this.data, null, 2), 'utf-8');
    } catch (err) {
      console.error('[Database] Failed to write database file:', err);
    }
  }

  async save(markUpdated = true) {
    this.saveToFile(markUpdated);
    if (this.pool) {
      try {
        await this.persistToPostgres();
      } catch (err) {
        console.error('[Database] Failed to persist to Postgres:', err.message);
      }
    }
  }

  async persistToPostgres() {
    if (!this.pool || !this.data) return;

    if (this._syncPromise) {
      this._pendingSync = true;
      return this._syncPromise;
    }

    this._syncPromise = (async () => {
      const client = await this.pool.connect();
      try {
        await client.query('BEGIN');
        for (const { key, table } of COLLECTIONS) {
          const items = Array.isArray(this.data[key]) ? this.data[key] : [];
          if (items.length > 0) {
            const ids = [];
            for (const item of items) {
              const id = String(item.id || item._id);
              ids.push(id);
              await client.query(
                `INSERT INTO "${table}" (id, data) VALUES ($1, $2)
                 ON CONFLICT (id) DO UPDATE SET data = EXCLUDED.data`,
                [id, JSON.stringify(item)]
              );
            }
            await client.query(
              `DELETE FROM "${table}" WHERE NOT (id = ANY($1::text[]))`,
              [ids]
            );
          } else {
            await client.query(`DELETE FROM "${table}"`);
          }
        }
        await client.query('COMMIT');
      } catch (err) {
        await client.query('ROLLBACK');
        console.error('[Database] Postgres save transaction failed:', err.message);
      } finally {
        client.release();
        this._syncPromise = null;
        if (this._pendingSync) {
          this._pendingSync = false;
          this.persistToPostgres().catch(() => {});
        }
      }
    })();

    return this._syncPromise;
  }

  restoreSnapshot(snapshot) {
    if (!snapshot || !Array.isArray(snapshot.users) || !Array.isArray(snapshot.clients)) {
      return false;
    }

    const collections = [
      'users', 'clients', 'programs', 'workoutLogs', 
      'nutritionLogs', 'sessions', 'payments', 'measurements', 
      'performanceMetrics', 'progressPhotos', 'notes', 'messages', 'checkins', 'notifications', 'templates'
    ];

    const merged = { ...snapshot };
    collections.forEach(col => {
      if (!Array.isArray(merged[col])) {
        merged[col] = Array.isArray(this.data?.[col]) ? [...this.data[col]] : [];
      }
    });

    // Ensure Trainer user is ALWAYS present and never erased
    if (!merged.users.some(u => u.role === 'trainer')) {
      const defaultTrainer = this.data?.users?.find(u => u.role === 'trainer') || {
        id: "user-trainer-1",
        email: "admin@thepushfittness.com",
        name: "Coach Pushkar Mayekar",
        role: "trainer",
        password: "admin123",
        phone: "+91 98765 43210",
        avatar: "https://images.unsplash.com/photo-1534528741775-53994a69daeb?auto=format&fit=crop&w=400&q=80",
        createdAt: "2026-10-02T11:07:59.360Z"
      };
      merged.users.unshift(defaultTrainer);
    }

    this.data = merged;
    this.data.lastUpdatedAt = Date.now();
    this.save(true);
    return true;
  }

  seedSampleRoster() {
    this.data = getSampleRosterData();
    this.save(true);
    return this.data;
  }

  reset() {
    this.data = JSON.parse(JSON.stringify(initialData));
    this.save(false);
    return this.data;
  }

  // --- Users & Auth ---
  findUserByEmail(identifier) {
    if (!identifier) return null;
    const cleanId = String(identifier).trim().toLowerCase();
    const digitsOnly = cleanId.replace(/\D/g, '');

    // 1. Exact email match
    let user = this.data.users.find(u => u.email.toLowerCase() === cleanId);
    if (user) return user;

    // 2. Trainer aliases (handle spelling of fitness vs fittness, coach, pushkar, admin)
    const isTrainerAlias = 
      cleanId === 'admin@thepushfitness.com' ||
      cleanId === 'admin@thepushfittness.com' ||
      cleanId === 'admin' ||
      cleanId === 'coach' ||
      cleanId === 'pushkar' ||
      cleanId.startsWith('coach.') ||
      cleanId.startsWith('coach@') ||
      cleanId.startsWith('pushkar@') ||
      cleanId.includes('pushkar') ||
      (digitsOnly && digitsOnly.endsWith('9876543210'));

    if (isTrainerAlias) {
      const trainer = this.data.users.find(u => u.role === 'trainer');
      if (trainer) return trainer;
    }

    // 3. Phone number match for any user
    if (digitsOnly.length >= 7) {
      user = this.data.users.find(u => {
        const uDigits = (u.phone || '').replace(/\D/g, '');
        return uDigits && (uDigits.includes(digitsOnly) || digitsOnly.includes(uDigits));
      });
      if (user) return user;
    }

    // 4. Client name match, first name, stripped name, or email prefix
    user = this.data.users.find(u => {
      const uName = (u.name || '').toLowerCase();
      const uEmail = (u.email || '').toLowerCase();
      const firstName = uName.split(' ')[0];
      const strippedName = uName.replace(/\s+/g, '');
      const strippedCleanId = cleanId.replace(/\s+/g, '');
      const emailPrefix = uEmail.split('@')[0];

      return (
        uName === cleanId ||
        firstName === cleanId ||
        strippedName === strippedCleanId ||
        uEmail === cleanId ||
        emailPrefix === cleanId ||
        uEmail.replace('fitness', 'fittness') === cleanId.replace('fitness', 'fittness')
      );
    });
    if (user) return user;

    return null;
  }

  findUserById(id) {
    return this.data.users.find(u => u.id === id);
  }

  // --- Clients ---
  getClients(filter = {}) {
    let clients = [...this.data.clients];
    if (filter.status && filter.status !== 'all') {
      clients = clients.filter(c => c.status === filter.status);
    }
    if (filter.paymentStatus && filter.paymentStatus !== 'all') {
      clients = clients.filter(c => c.paymentStatus === filter.paymentStatus);
    }
    if (filter.adherenceStatus && filter.adherenceStatus !== 'all') {
      clients = clients.filter(c => c.adherenceStatus === filter.adherenceStatus);
    }
    if (filter.source && filter.source !== 'all') {
      clients = clients.filter(c => c.acquisitionSource === filter.source);
    }
    if (filter.search) {
      const q = filter.search.toLowerCase();
      clients = clients.filter(c => 
        c.name.toLowerCase().includes(q) ||
        c.email.toLowerCase().includes(q) ||
        (c.phone && c.phone.includes(q)) ||
        (c.currentGoal && c.currentGoal.toLowerCase().includes(q))
      );
    }
    return clients;
  }

  getClientById(id) {
    return this.data.clients.find(c => c.id === id);
  }

  createClient(clientData) {
    const id = `client-${Date.now()}`;
    const userId = `user-${id}`;
    const clientPassword = clientData.password || 'client123';
    
    // Create companion user account for client login
    const newUser = {
      id: userId,
      email: clientData.email,
      name: clientData.name,
      role: 'client',
      clientId: id,
      password: clientPassword,
      phone: clientData.phone || '',
      avatar: clientData.avatar || `https://api.dicebear.com/7.x/avataaars/svg?seed=${encodeURIComponent(clientData.name)}`,
      createdAt: new Date().toISOString()
    };
    this.data.users.push(newUser);

    const newClient = {
      id,
      userId,
      name: clientData.name,
      email: clientData.email,
      password: clientPassword,
      phone: clientData.phone || '',
      avatar: newUser.avatar,
      dateOfBirth: clientData.dateOfBirth || '',
      gender: clientData.gender || 'Not specified',
      occupation: clientData.occupation || '',
      emergencyContact: clientData.emergencyContact || '',
      startDate: clientData.startDate || new Date().toISOString().split('T')[0],
      status: clientData.status || (clientData.paymentStatus === 'paid' ? 'active' : 'onboarding'),
      trainingMode: clientData.trainingMode || (clientData.trainingType?.toLowerCase().includes('online') ? 'online' : 'offline'),
      trainingType: clientData.trainingType || (clientData.trainingMode === 'online' ? 'Online Coaching' : 'Offline Studio Coaching'),
      trainingDays: clientData.trainingDays || (clientData.autoSchedule?.scheduleOption === 'TTS' ? ['Tuesday', 'Thursday', 'Saturday'] : ['Monday', 'Wednesday', 'Friday']),
      sessionTime: clientData.sessionTime || clientData.autoSchedule?.time || '10:00 AM',
      trainingFrequency: clientData.trainingFrequency || '3x per week',
      currentGoal: clientData.currentGoal || '',
      goalsList: clientData.goalsList || (clientData.currentGoal ? [clientData.currentGoal] : []),
      acquisitionSource: clientData.acquisitionSource || 'Direct',
      heightCm: clientData.heightCm ? Number(clientData.heightCm) : null,
      weightKg: clientData.weightKg ? Number(clientData.weightKg) : null,
      startingWeightKg: clientData.startingWeightKg ? Number(clientData.startingWeightKg) : (clientData.weightKg ? Number(clientData.weightKg) : null),
      targetWeightKg: clientData.targetWeightKg ? Number(clientData.targetWeightKg) : null,
      profileCompleted: !!(clientData.heightCm && clientData.weightKg && clientData.phone && clientData.dateOfBirth),
      trainingExperience: clientData.trainingExperience || 'Beginner',
      fitnessLevel: clientData.fitnessLevel || 'Beginner',
      injuries: clientData.injuries || 'None',
      restrictions: clientData.restrictions || 'None',
      equipmentAvailability: clientData.equipmentAvailability || (clientData.trainingMode === 'online' ? 'Home / Commercial Gym' : 'The Push Fitness Studio'),
      lifestyleLevel: clientData.lifestyleLevel || 'Moderate',

      dietaryPreference: clientData.dietaryPreference || 'Omnivore',
      allergies: clientData.allergies || 'None',
      foodsAvoided: clientData.foodsAvoided || 'None',
      dailyCalorieTarget: Number(clientData.dailyCalorieTarget) || 2000,
      proteinTargetG: Number(clientData.proteinTargetG) || 140,
      carbsTargetG: Number(clientData.carbsTargetG) || 200,
      fatsTargetG: Number(clientData.fatsTargetG) || 60,
      waterTargetMl: Number(clientData.waterTargetMl) || 2500,
      nutritionNotes: clientData.nutritionNotes || '',

      adherenceScore: 100,
      adherenceStatus: 'Excellent',
      workoutAdherence: 100,
      nutritionAdherence: 100,
      sessionAttendance: 100,
      checkinAdherence: 100,

      sessionsPurchased: Number(clientData.sessionsPurchased) || 12,
      sessionsCompleted: 0,
      sessionsRemaining: Number(clientData.sessionsPurchased) || 12,
      sessionsCancelled: 0,
      sessionsMissed: 0,

      planName: clientData.planName || 'Personal Coaching Package (12 Sessions)',
      monthlyPrice: Number(clientData.monthlyPrice) || 18000,
      billingCycle: clientData.billingCycle || 'Monthly',
      paymentStatus: clientData.paymentStatus || 'paid', // Prepaid by default
      nextPaymentDate: clientData.nextPaymentDate || new Date(Date.now() + 30*24*3600*1000).toISOString().split('T')[0],
      amountPaidToDate: 0,
      renewalsCount: 0,
      lifetimeRevenue: 0,
      lastSessionDate: null,
      lastPaymentDate: null,
      lastActivityDate: new Date().toISOString().split('T')[0],

      onboardingStep: 1,
      customFields: clientData.customFields || {},
      consentForMarketingPhotos: !!clientData.consentForMarketingPhotos
    };

    // Auto-record upfront advance payment if status is paid (Prepaid Coaching Model)
    const initialAmount = Number(newClient.monthlyPrice) || 18000;
    if (newClient.paymentStatus === 'paid') {
      const initialPayment = {
        id: `pay-${Date.now()}`,
        clientId: id,
        clientName: newClient.name,
        referenceId: clientData.paymentReference || `TXN_${Date.now().toString().slice(-6)}`,
        planName: newClient.planName,
        amount: initialAmount,
        billingCycle: newClient.billingCycle,
        dueDate: newClient.startDate,
        paidDate: newClient.startDate || new Date().toISOString().split('T')[0],
        status: 'paid',
        paymentMethod: clientData.paymentMethod || 'UPI (GPay / PhonePe)',
        notes: clientData.paymentNotes || 'Upfront coaching package payment received beforehand',
        createdAt: new Date().toISOString()
      };
      this.data.payments.push(initialPayment);

      newClient.lastPaymentDate = initialPayment.paidDate;
      newClient.amountPaidToDate = initialAmount;
      newClient.lifetimeRevenue = initialAmount;
      newClient.renewalsCount = 1;
    }

    this.data.clients.push(newClient);

    // Initial timeline event
    this.addTimelineEvent(
      id, 
      'client_created', 
      'Client Onboarded (Prepaid)', 
      `Account activated with ${newClient.sessionsPurchased} prepaid sessions. Upfront fee: ₹${initialAmount.toLocaleString()} (${newClient.paymentStatus === 'paid' ? 'Paid' : 'Pending'}).`
    );

    // Initial measurement
    if (newClient.weightKg) {
      this.addMeasurement({
        clientId: id,
        date: newClient.startDate,
        weightKg: newClient.weightKg,
        bodyFatPercent: null,
        chestCm: null,
        waistCm: null,
        hipsCm: null,
        armsCm: null,
        thighsCm: null,
        customFields: {}
      });
    }

    // Auto-generate recurring 3x/week sessions if requested
    if (clientData.autoSchedule && clientData.autoSchedule.enabled) {
      const {
        startDate,
        scheduleOption = 'MWF', // 'MWF' (Mon/Wed/Fri) or 'TTS' (Tue/Thu/Sat)
        time = '10:00 AM',
        sessionCount = Number(newClient.sessionsPurchased) || 12,
        location = 'The Push Fitness Studio',
        sessionType = 'Personal Training Session'
      } = clientData.autoSchedule;

      const targetDays = scheduleOption === 'TTS' ? [2, 4, 6] : [1, 3, 5];
      const startStr = startDate || newClient.startDate || new Date().toISOString().split('T')[0];
      const [year, month, day] = startStr.split('-').map(Number);
      const current = new Date(year, month - 1, day);
      const sessionsToCreate = [];
      let loopCount = 0;

      while (sessionsToCreate.length < sessionCount && loopCount < 400) {
        const dayOfWeek = current.getDay();
        if (targetDays.includes(dayOfWeek)) {
          const y = current.getFullYear();
          const m = String(current.getMonth() + 1).padStart(2, '0');
          const d = String(current.getDate()).padStart(2, '0');
          sessionsToCreate.push({
            id: `sess-${Date.now()}-${sessionsToCreate.length}-${Math.random().toString(36).substr(2, 5)}`,
            trainerId: 'user-trainer-1',
            clientId: id,
            clientName: newClient.name,
            date: `${y}-${m}-${d}`,
            time,
            durationMinutes: 60,
            location,
            sessionType,
            status: 'scheduled',
            notes: `Auto-generated ${scheduleOption === 'TTS' ? 'Tue/Thu/Sat' : 'Mon/Wed/Fri'} session #${sessionsToCreate.length + 1}`,
            createdAt: new Date().toISOString()
          });
        }
        current.setDate(current.getDate() + 1);
        loopCount++;
      }

      this.data.sessions.push(...sessionsToCreate);
      newClient.firstSessionDate = sessionsToCreate[0]?.date || null;
      newClient.scheduledSessionsCount = sessionsToCreate.length;

      this.addTimelineEvent(
        id,
        'sessions_scheduled',
        'Training Schedule Initialized',
        `Auto-scheduled ${sessionsToCreate.length} sessions on ${scheduleOption === 'TTS' ? 'Tue/Thu/Sat' : 'Mon/Wed/Fri'} starting ${startStr}.`
      );
    }

    this.save();
    return newClient;
  }

  updateClient(id, updates) {
    const idx = this.data.clients.findIndex(c => c.id === id);
    if (idx === -1) return null;
    
    const existing = this.data.clients[idx];
    const merged = { ...existing, ...updates, id };

    if (updates.heightCm !== undefined) merged.heightCm = Number(updates.heightCm) || 0;
    if (updates.weightKg !== undefined) {
      merged.weightKg = Number(updates.weightKg) || 0;
      if (!merged.startingWeightKg || merged.startingWeightKg === 0) {
        merged.startingWeightKg = merged.weightKg;
      }
    }
    if (updates.startingWeightKg !== undefined) merged.startingWeightKg = Number(updates.startingWeightKg) || 0;
    if (updates.targetWeightKg !== undefined) merged.targetWeightKg = Number(updates.targetWeightKg) || 0;
    if (updates.dailyCalorieTarget !== undefined) merged.dailyCalorieTarget = Number(updates.dailyCalorieTarget) || 0;
    if (updates.proteinTargetG !== undefined) merged.proteinTargetG = Number(updates.proteinTargetG) || 0;
    if (updates.carbsTargetG !== undefined) merged.carbsTargetG = Number(updates.carbsTargetG) || 0;
    if (updates.fatsTargetG !== undefined) merged.fatsTargetG = Number(updates.fatsTargetG) || 0;
    if (updates.waterTargetMl !== undefined) merged.waterTargetMl = Number(updates.waterTargetMl) || 0;
    if (updates.monthlyPrice !== undefined) merged.monthlyPrice = Number(updates.monthlyPrice) || 0;
    if (updates.currentGoal !== undefined) {
      merged.currentGoal = updates.currentGoal;
      if (updates.currentGoal && (!merged.goalsList || merged.goalsList.length === 0)) {
        merged.goalsList = [updates.currentGoal];
      }
    }

    if (updates.sessionsPurchased !== undefined || updates.sessionsCompleted !== undefined) {
      merged.sessionsPurchased = Number(merged.sessionsPurchased) || 0;
      merged.sessionsCompleted = Number(merged.sessionsCompleted) || 0;
      merged.sessionsRemaining = Math.max(0, merged.sessionsPurchased - merged.sessionsCompleted);
    }

    if (merged.heightCm && merged.weightKg && merged.phone && merged.dateOfBirth) {
      merged.profileCompleted = true;
    }

    this.data.clients[idx] = merged;
    
    // Update companion user record if name, email, avatar, phone, or password changed
    const user = this.data.users.find(u => u.clientId === id);
    if (user) {
      if (updates.name) user.name = updates.name.trim();
      if (updates.email) user.email = updates.email.toLowerCase().trim();
      if (updates.avatar) user.avatar = updates.avatar;
      if (updates.phone !== undefined) user.phone = updates.phone;
      if (updates.password && updates.password.trim()) {
        user.password = updates.password.trim();
        this.data.clients[idx].password = updates.password.trim();
      }
    }

    // Propagate updated client name to sessions, payments, checkins
    if (updates.name && updates.name !== existing.name) {
      this.data.sessions.forEach(s => { if (s.clientId === id) s.clientName = updates.name; });
      this.data.payments.forEach(p => { if (p.clientId === id) p.clientName = updates.name; });
      this.data.checkins.forEach(c => { if (c.clientId === id) c.clientName = updates.name; });
    }

    this.addTimelineEvent(id, 'profile_updated', 'Client Profile Updated', 'Coach updated client profile & plan settings.');
    this.save();
    return this.data.clients[idx];
  }

  archiveClient(id) {
    return this.updateClient(id, { status: 'archived' });
  }

  restoreClient(id) {
    return this.updateClient(id, { status: 'active' });
  }

  deleteClient(id) {
    const clientIdx = this.data.clients.findIndex(c => c.id === id);
    if (clientIdx === -1) return false;
    
    this.data.clients.splice(clientIdx, 1);
    this.data.users = this.data.users.filter(u => u.clientId !== id);
    this.data.programs = this.data.programs.filter(p => p.clientId !== id);
    this.data.workoutLogs = this.data.workoutLogs.filter(w => w.clientId !== id);
    this.data.nutritionLogs = this.data.nutritionLogs.filter(n => n.clientId !== id);
    this.data.sessions = this.data.sessions.filter(s => s.clientId !== id);
    this.data.payments = this.data.payments.filter(p => p.clientId !== id);
    this.data.measurements = this.data.measurements.filter(m => m.clientId !== id);
    this.data.performanceMetrics = this.data.performanceMetrics.filter(m => m.clientId !== id);
    this.data.progressPhotos = this.data.progressPhotos.filter(p => p.clientId !== id);
    this.data.notes = this.data.notes.filter(n => n.clientId !== id);
    this.data.messages = this.data.messages.filter(m => m.clientId !== id);
    this.data.checkins = this.data.checkins.filter(c => c.clientId !== id);
    this.data.timelineEvents = this.data.timelineEvents.filter(t => t.clientId !== id);
    
    this.save();
    return true;
  }

  // --- Programs & Workouts ---
  getProgramsByClient(clientId) {
    return this.data.programs.filter(p => p.clientId === clientId);
  }

  getProgramById(id) {
    return this.data.programs.find(p => p.id === id);
  }

  createProgram(programData) {
    const id = `prog-${Date.now()}`;
    const newProgram = {
      id,
      ...programData,
      status: programData.status || 'active',
      createdAt: new Date().toISOString()
    };
    this.data.programs.push(newProgram);
    
    if (newProgram.clientId) {
      this.addTimelineEvent(newProgram.clientId, 'program_assigned', 'Program Assigned', `Coach assigned new program: "${newProgram.name}".`);
      
      // Notify client
      const user = this.data.users.find(u => u.clientId === newProgram.clientId);
      if (user) {
        this.addNotification({
          userId: user.id,
          role: 'client',
          title: 'New Program Assigned!',
          message: `Coach Pushkar assigned you "${newProgram.name}". Check out your workouts!`,
          type: 'workout',
          link: '/workouts'
        });
      }
    }
    
    this.save();
    return newProgram;
  }

  updateProgram(id, updates) {
    const idx = this.data.programs.findIndex(p => p.id === id);
    if (idx === -1) return null;
    this.data.programs[idx] = { ...this.data.programs[idx], ...updates, id };
    this.save();
    return this.data.programs[idx];
  }

  deleteProgram(id) {
    this.data.programs = this.data.programs.filter(p => p.id !== id);
    this.save();
    return true;
  }

  // --- Workout Logs ---
  getWorkoutLogsByClient(clientId) {
    return this.data.workoutLogs
      .filter(w => w.clientId === clientId)
      .sort((a, b) => new Date(b.date) - new Date(a.date));
  }

  createWorkoutLog(logData) {
    const id = `log-${Date.now()}`;
    const newLog = {
      id,
      ...logData,
      date: logData.date || new Date().toISOString().split('T')[0],
      createdAt: new Date().toISOString()
    };
    this.data.workoutLogs.push(newLog);

    // Update client last activity
    const client = this.getClientById(logData.clientId);
    if (client) {
      client.lastActivityDate = newLog.date;
      this.addTimelineEvent(
        client.id,
        'workout_completed',
        'Workout Completed',
        `Completed ${newLog.workoutName || 'Workout'} (${newLog.durationMinutes || 45} mins). Total volume: ${newLog.totalVolumeKg || 0} kg.`
      );

      // Recalculate adherence
      this.recalculateClientAdherence(client.id);
    }

    // Check for 1RM PRs from exercises completed
    if (Array.isArray(newLog.exercisesCompleted)) {
      newLog.exercisesCompleted.forEach(ex => {
        if (Array.isArray(ex.sets)) {
          ex.sets.forEach(set => {
            if (set.completed && set.weightKg > 0 && set.reps > 0) {
              const est1RM = Math.round(set.weightKg * (1 + set.reps / 30));
              this.recordPerformanceMetric({
                clientId: logData.clientId,
                exerciseName: ex.exerciseName,
                date: newLog.date,
                value: set.weightKg,
                unit: 'kg',
                reps: set.reps,
                estimated1RM: est1RM
              });
            }
          });
        }
      });
    }

    // Trainer notification
    this.addNotification({
      userId: 'user-trainer-1',
      role: 'trainer',
      title: 'Workout Completed',
      message: `${client ? client.name : 'Client'} completed "${newLog.workoutName || 'Workout'}"!`,
      type: 'workout',
      link: `/clients/${logData.clientId}?tab=workout-history`
    });

    this.save();
    return newLog;
  }

  updateWorkoutLog(id, updates) {
    const idx = this.data.workoutLogs.findIndex(w => w.id === id);
    if (idx === -1) return null;
    this.data.workoutLogs[idx] = { 
      ...this.data.workoutLogs[idx], 
      ...updates, 
      id, 
      updatedAt: new Date().toISOString() 
    };
    this.save();
    return this.data.workoutLogs[idx];
  }

  // --- Nutrition Logs ---
  getNutritionLogsByClient(clientId) {
    return this.data.nutritionLogs
      .filter(n => n.clientId === clientId)
      .sort((a, b) => new Date(b.date) - new Date(a.date));
  }

  saveNutritionLog(logData) {
    const existingIdx = this.data.nutritionLogs.findIndex(
      n => n.clientId === logData.clientId && n.date === logData.date
    );

    let result;
    if (existingIdx >= 0) {
      this.data.nutritionLogs[existingIdx] = {
        ...this.data.nutritionLogs[existingIdx],
        ...logData
      };
      result = this.data.nutritionLogs[existingIdx];
    } else {
      result = {
        id: `nutr-${Date.now()}`,
        ...logData,
        createdAt: new Date().toISOString()
      };
      this.data.nutritionLogs.push(result);
    }

    const client = this.getClientById(logData.clientId);
    if (client) {
      client.lastActivityDate = logData.date;
      this.recalculateClientAdherence(client.id);
    }

    this.save();
    return result;
  }

  // --- Sessions ---
  getSessions(filter = {}) {
    let sessions = [...this.data.sessions];
    if (filter.clientId) {
      sessions = sessions.filter(s => s.clientId === filter.clientId);
    }
    if (filter.status && filter.status !== 'all') {
      sessions = sessions.filter(s => s.status === filter.status);
    }
    return sessions.sort((a, b) => new Date(`${b.date} ${b.time}`) - new Date(`${a.date} ${a.time}`));
  }

  createSession(sessionData) {
    const client = this.getClientById(sessionData.clientId);
    const id = sessionData.id || `sess-${Date.now()}-${Math.random().toString(36).substr(2, 5)}`;
    const newSession = {
      id,
      trainerId: 'user-trainer-1',
      ...sessionData,
      clientName: client ? client.name : (sessionData.clientName || 'Client'),
      status: sessionData.status || 'scheduled',
      createdAt: new Date().toISOString()
    };
    this.data.sessions.push(newSession);

    // Notify client
    if (client) {
      const user = this.data.users.find(u => u.clientId === client.id);
      if (user) {
        this.addNotification({
          userId: user.id,
          role: 'client',
          title: 'New Session Scheduled',
          message: `Session booked for ${newSession.date} at ${newSession.time} (${newSession.sessionType}).`,
          type: 'session',
          link: '/schedule'
        });
      }
    }

    this.save();
    return newSession;
  }

  createSessionsBulk(sessionsArray) {
    if (!Array.isArray(sessionsArray) || sessionsArray.length === 0) return [];
    const createdList = [];
    const affectedClientIds = new Set();

    for (let i = 0; i < sessionsArray.length; i++) {
      const s = sessionsArray[i];
      const client = this.getClientById(s.clientId);
      const id = s.id || `sess-${Date.now()}-${i}-${Math.random().toString(36).substr(2, 5)}`;
      const newSession = {
        id,
        trainerId: 'user-trainer-1',
        ...s,
        clientName: client ? client.name : (s.clientName || 'Client'),
        status: s.status || 'scheduled',
        createdAt: new Date().toISOString()
      };
      this.data.sessions.push(newSession);
      createdList.push(newSession);
      if (s.clientId) affectedClientIds.add(s.clientId);
    }

    // Recalculate sessions for all affected clients
    for (const cid of affectedClientIds) {
      const client = this.getClientById(cid);
      if (client) {
        const clientSessions = this.data.sessions.filter(sess => sess.clientId === cid);
        client.sessionsCompleted = clientSessions.filter(sess => sess.status === 'completed').length;
        client.sessionsRemaining = Math.max(0, (client.sessionsPurchased || 0) - client.sessionsCompleted);
      }
    }

    this.save();
    return createdList;
  }

  updateSession(id, updates) {
    const idx = this.data.sessions.findIndex(s => s.id === id);
    if (idx === -1) return null;
    const oldSession = this.data.sessions[idx];

    const targetClientId = updates.clientId || oldSession.clientId;
    const targetClient = this.getClientById(targetClientId);
    const clientName = targetClient ? targetClient.name : (updates.clientName || oldSession.clientName);

    const updated = { 
      ...oldSession, 
      ...updates, 
      id, 
      clientId: targetClientId,
      clientName,
      durationMinutes: updates.durationMinutes !== undefined ? Number(updates.durationMinutes) : (oldSession.durationMinutes || 60)
    };
    this.data.sessions[idx] = updated;

    // Recalculate session counts for target client
    if (targetClient) {
      const clientSessions = this.data.sessions.filter(s => s.clientId === targetClient.id);
      targetClient.sessionsCompleted = clientSessions.filter(s => s.status === 'completed').length;
      targetClient.sessionsCancelled = clientSessions.filter(s => s.status === 'cancelled').length;
      targetClient.sessionsMissed = clientSessions.filter(s => s.status === 'no-show').length;
      targetClient.sessionsRemaining = Math.max(0, (targetClient.sessionsPurchased || 0) - targetClient.sessionsCompleted);

      if (updates.status === 'completed' && oldSession.status !== 'completed') {
        targetClient.lastSessionDate = updated.date;
        this.addTimelineEvent(
          targetClient.id,
          'session_completed',
          'Training Session Completed',
          `${updated.sessionType} at ${updated.location || 'Studio'} completed.${updated.workoutDone ? ` Workout: ${updated.workoutDone.dayName || updated.workoutDone.workoutName || 'Routine'}` : ''}`
        );
      }

      // Sync workoutDone to workoutLogs
      if (updated.workoutDone) {
        const existingLogIdx = this.data.workoutLogs.findIndex(w => w.sessionId === id);
        const exercisesCompleted = (updated.workoutDone.exercises || []).map(ex => ({
          exerciseName: ex.name,
          alternative: ex.alternative || '',
          notes: ex.notes || '',
          sets: (ex.sets || []).map(s => ({
            setNum: s.setNum,
            weight: s.weight !== undefined && s.weight !== null ? Number(s.weight) : (Number(s.weightKg) || 0),
            weightKg: Number(s.weightKg) || 0,
            weightUnit: s.weightUnit || updated.workoutDone.weightUnit || 'kg',
            reps: Number(s.reps) || 0,
            seconds: Number(s.seconds) || 0,
            completed: s.completed !== false
          }))
        }));

        const totalVol = exercisesCompleted.reduce((sum, ex) => {
          return sum + ex.sets.reduce((sSum, s) => s.completed ? sSum + (s.weightKg * s.reps) : sSum, 0);
        }, 0);

        updated.workoutDone.totalVolumeKg = totalVol;

        const logPayload = {
          sessionId: id,
          clientId: targetClientId,
          workoutName: updated.workoutDone.dayName || updated.workoutDone.workoutName || `${updated.sessionType} Workout`,
          programId: updated.workoutDone.programId || null,
          programName: updated.workoutDone.programName || null,
          dayNumber: updated.workoutDone.dayNumber || 1,
          date: updated.date,
          durationMinutes: updated.durationMinutes,
          totalVolumeKg: totalVol,
          exercisesCompleted,
          finisher: updated.workoutDone.finisher || null,
          notes: updated.workoutDone.sessionNotes || updated.notes || '',
          rpe: updated.workoutDone.rpe || 8
        };

        if (existingLogIdx >= 0) {
          this.data.workoutLogs[existingLogIdx] = {
            ...this.data.workoutLogs[existingLogIdx],
            ...logPayload,
            updatedAt: new Date().toISOString()
          };
        } else if (updated.status === 'completed') {
          this.createWorkoutLog(logPayload);
        }
      }

      this.recalculateClientAdherence(targetClient.id);
    }

    // If client was changed, also recalculate old client
    if (oldSession.clientId && oldSession.clientId !== targetClientId) {
      const oldClient = this.getClientById(oldSession.clientId);
      if (oldClient) {
        const oldClientSessions = this.data.sessions.filter(s => s.clientId === oldClient.id);
        oldClient.sessionsCompleted = oldClientSessions.filter(s => s.status === 'completed').length;
        oldClient.sessionsCancelled = oldClientSessions.filter(s => s.status === 'cancelled').length;
        oldClient.sessionsMissed = oldClientSessions.filter(s => s.status === 'no-show').length;
        oldClient.sessionsRemaining = Math.max(0, (oldClient.sessionsPurchased || 0) - oldClient.sessionsCompleted);
        this.recalculateClientAdherence(oldClient.id);
      }
    }

    this.save();
    return updated;
  }

  deleteSession(id) {
    const session = this.data.sessions.find(s => s.id === id);
    if (!session) return false;
    this.data.sessions = this.data.sessions.filter(s => s.id !== id);

    const client = this.getClientById(session.clientId);
    if (client) {
      const clientSessions = this.data.sessions.filter(s => s.clientId === client.id);
      client.sessionsCompleted = clientSessions.filter(s => s.status === 'completed').length;
      client.sessionsCancelled = clientSessions.filter(s => s.status === 'cancelled').length;
      client.sessionsMissed = clientSessions.filter(s => s.status === 'no-show').length;
      client.sessionsRemaining = Math.max(0, (client.sessionsPurchased || 0) - client.sessionsCompleted);
      this.recalculateClientAdherence(client.id);
    }

    this.save();
    return true;
  }

  // --- Payments ---
  getPayments(filter = {}) {
    let payments = [...this.data.payments];
    if (filter.clientId) {
      payments = payments.filter(p => p.clientId === filter.clientId);
    }
    if (filter.status && filter.status !== 'all') {
      payments = payments.filter(p => p.status === filter.status);
    }
    return payments.sort((a, b) => new Date(b.dueDate) - new Date(a.dueDate));
  }

  createPayment(paymentData) {
    const client = this.getClientById(paymentData.clientId);
    const id = `pay-${Date.now()}`;
    const newPayment = {
      id,
      ...paymentData,
      clientName: client ? client.name : (paymentData.clientName || 'Client'),
      referenceId: paymentData.referenceId || `TXN_${Date.now().toString().slice(-6)}`,
      status: paymentData.status || 'paid',
      paidDate: paymentData.status === 'paid' ? (paymentData.paidDate || new Date().toISOString().split('T')[0]) : null,
      createdAt: new Date().toISOString()
    };
    this.data.payments.push(newPayment);

    if (client && newPayment.status === 'paid') {
      client.lastPaymentDate = newPayment.paidDate;
      client.paymentStatus = 'paid';
      client.amountPaidToDate = (client.amountPaidToDate || 0) + Number(newPayment.amount);
      client.lifetimeRevenue = (client.lifetimeRevenue || 0) + Number(newPayment.amount);
      client.renewalsCount = (client.renewalsCount || 0) + 1;

      // If sessions are credited with this payment (e.g. 12 sessions for monthly renewal)
      if (paymentData.sessionsToAdd && Number(paymentData.sessionsToAdd) > 0) {
        const added = Number(paymentData.sessionsToAdd);
        client.sessionsPurchased = (Number(client.sessionsPurchased) || 0) + added;
        client.sessionsRemaining = Math.max(0, client.sessionsPurchased - (Number(client.sessionsCompleted) || 0));
        
        // Extend next payment date by 30 days
        const nextDateObj = new Date(newPayment.paidDate || Date.now());
        nextDateObj.setDate(nextDateObj.getDate() + 30);
        client.nextPaymentDate = nextDateObj.toISOString().split('T')[0];
      }

      this.addTimelineEvent(
        client.id,
        'payment_received',
        'Advance Payment Recorded',
        `Recorded ₹${Number(newPayment.amount).toLocaleString()} for ${newPayment.planName} via ${newPayment.paymentMethod || 'UPI'}.${paymentData.sessionsToAdd ? ` Added +${paymentData.sessionsToAdd} sessions (Total remaining: ${client.sessionsRemaining}).` : ''}`
      );
    }

    this.save();
    return newPayment;
  }

  // Instant 1-Click Package Renewal for Prepaid Coaching
  renewClientPackage(clientId, renewalData = {}) {
    const client = this.getClientById(clientId);
    if (!client) return null;

    const amount = Number(renewalData.amount) || Number(client.monthlyPrice) || 18000;
    const sessionsToAdd = Number(renewalData.sessionsToAdd) || 12;
    const paymentMethod = renewalData.paymentMethod || 'UPI (GPay / PhonePe)';
    const paidDate = renewalData.paidDate || new Date().toISOString().split('T')[0];

    client.sessionsPurchased = (Number(client.sessionsPurchased) || 0) + sessionsToAdd;
    client.sessionsRemaining = Math.max(0, client.sessionsPurchased - (Number(client.sessionsCompleted) || 0));
    client.monthlyPrice = amount;
    client.paymentStatus = 'paid';
    client.lastPaymentDate = paidDate;
    client.amountPaidToDate = (Number(client.amountPaidToDate) || 0) + amount;
    client.lifetimeRevenue = (Number(client.lifetimeRevenue) || 0) + amount;
    client.renewalsCount = (Number(client.renewalsCount) || 0) + 1;

    // Extend nextPaymentDate by 30 days from paid date
    const nextDateObj = new Date(paidDate);
    nextDateObj.setDate(nextDateObj.getDate() + 30);
    client.nextPaymentDate = nextDateObj.toISOString().split('T')[0];

    const paymentId = `pay-${Date.now()}`;
    const newPayment = {
      id: paymentId,
      clientId: client.id,
      clientName: client.name,
      referenceId: renewalData.referenceId || `TXN_${Date.now().toString().slice(-6)}`,
      planName: client.planName || 'Personal Coaching Package (12 Sessions)',
      amount,
      billingCycle: client.billingCycle || 'Monthly',
      dueDate: paidDate,
      paidDate,
      status: 'paid',
      paymentMethod,
      notes: renewalData.notes || `Package renewed upfront: ₹${amount.toLocaleString()} for +${sessionsToAdd} coaching sessions`,
      createdAt: new Date().toISOString()
    };
    this.data.payments.push(newPayment);

    this.addTimelineEvent(
      client.id,
      'package_renewed',
      'Package Renewed Upfront',
      `Advance payment of ₹${amount.toLocaleString()} received via ${paymentMethod}. Credited ${sessionsToAdd} new sessions (Total remaining: ${client.sessionsRemaining}).`
    );

    this.save();
    return { client, payment: newPayment };
  }

  // Quick 1-Click Log Session from Client Roster
  quickLogSession(clientId, details = {}) {
    const client = this.getClientById(clientId);
    if (!client) return null;

    const todayStr = new Date().toISOString().split('T')[0];
    const sessionTime = details.time || '10:00 AM';

    const newSession = {
      id: `sess-${Date.now()}-${Math.random().toString(36).substr(2, 5)}`,
      trainerId: 'user-trainer-1',
      clientId: client.id,
      clientName: client.name,
      date: details.date || todayStr,
      time: sessionTime,
      durationMinutes: details.durationMinutes || 60,
      location: details.location || 'The Push Fitness Studio',
      sessionType: details.sessionType || 'Personal Training Session',
      status: 'completed',
      notes: details.notes || '1-Click completed session logged from client roster',
      completedAt: new Date().toISOString(),
      createdAt: new Date().toISOString()
    };

    this.data.sessions.push(newSession);

    // Recalculate sessions
    client.sessionsCompleted = (Number(client.sessionsCompleted) || 0) + 1;
    client.sessionsRemaining = Math.max(0, (Number(client.sessionsPurchased) || 0) - client.sessionsCompleted);
    client.lastSessionDate = newSession.date;
    client.lastActivityDate = todayStr;

    this.addTimelineEvent(
      client.id,
      'session_completed',
      'Coaching Session Completed',
      `Completed session with Coach Pushkar. ${client.sessionsRemaining} sessions left in prepaid package.`
    );

    this.save();
    return { client, session: newSession };
  }

  updatePayment(id, updates) {
    const idx = this.data.payments.findIndex(p => p.id === id);
    if (idx === -1) return null;
    const oldPayment = this.data.payments[idx];

    const newAmount = updates.amount !== undefined ? Number(updates.amount) : Number(oldPayment.amount);
    const oldAmount = Number(oldPayment.amount) || 0;

    const updated = {
      ...oldPayment,
      ...updates,
      amount: newAmount,
      id
    };
    this.data.payments[idx] = updated;

    const client = this.getClientById(updated.clientId);
    if (client) {
      const oldPaid = oldPayment.status === 'paid';
      const newPaid = updated.status === 'paid';

      if (oldPaid && newPaid) {
        // Price / amount changed while both paid
        const diff = newAmount - oldAmount;
        if (diff !== 0) {
          client.amountPaidToDate = Math.max(0, (Number(client.amountPaidToDate) || 0) + diff);
          client.lifetimeRevenue = Math.max(0, (Number(client.lifetimeRevenue) || 0) + diff);
        }
      } else if (!oldPaid && newPaid) {
        // Transitioned from due/overdue to paid
        client.paymentStatus = 'paid';
        client.lastPaymentDate = updated.paidDate || new Date().toISOString().split('T')[0];
        client.amountPaidToDate = (Number(client.amountPaidToDate) || 0) + newAmount;
        client.lifetimeRevenue = (Number(client.lifetimeRevenue) || 0) + newAmount;
      } else if (oldPaid && !newPaid) {
        // Transitioned from paid back to due/overdue
        client.paymentStatus = updated.status;
        client.amountPaidToDate = Math.max(0, (Number(client.amountPaidToDate) || 0) - oldAmount);
        client.lifetimeRevenue = Math.max(0, (Number(client.lifetimeRevenue) || 0) - oldAmount);
      }

      // Sync monthlyPrice if requested or updated
      if (updates.updateMonthlyPrice || updates.amount) {
        client.monthlyPrice = newAmount;
      }

      this.addTimelineEvent(
        client.id,
        'payment_updated',
        'Payment Record Updated',
        `Updated invoice: ₹${newAmount.toLocaleString()} (${updated.status.toUpperCase()}).`
      );
    }

    this.save();
    return updated;
  }

  deletePayment(id) {
    const idx = this.data.payments.findIndex(p => p.id === id);
    if (idx === -1) return false;
    const payment = this.data.payments[idx];

    const client = this.getClientById(payment.clientId);
    if (client && payment.status === 'paid') {
      const amt = Number(payment.amount) || 0;
      client.amountPaidToDate = Math.max(0, (Number(client.amountPaidToDate) || 0) - amt);
      client.lifetimeRevenue = Math.max(0, (Number(client.lifetimeRevenue) || 0) - amt);

      this.addTimelineEvent(
        client.id,
        'payment_deleted',
        'Payment Removed',
        `Deleted payment record of ₹${amt.toLocaleString()} (${payment.referenceId || payment.planName}).`
      );
    }

    this.data.payments.splice(idx, 1);
    this.save();
    return true;
  }

  // --- Measurements & Progress ---
  getMeasurementsByClient(clientId) {
    return this.data.measurements
      .filter(m => m.clientId === clientId)
      .sort((a, b) => new Date(a.date) - new Date(b.date));
  }

  addMeasurement(measData) {
    const id = `meas-${Date.now()}`;
    const newMeas = {
      id,
      ...measData,
      date: measData.date || new Date().toISOString().split('T')[0],
      createdAt: new Date().toISOString()
    };
    this.data.measurements.push(newMeas);

    const client = this.getClientById(measData.clientId);
    if (client && newMeas.weightKg) {
      client.weightKg = Number(newMeas.weightKg);
      client.lastActivityDate = newMeas.date;
      this.addTimelineEvent(
        client.id,
        'measurement_updated',
        'Measurements Logged',
        `Body weight updated to ${newMeas.weightKg} kg.`
      );
    }

    this.save();
    return newMeas;
  }

  // --- Performance Metrics ---
  getPerformanceMetrics(clientId) {
    return this.data.performanceMetrics
      .filter(p => p.clientId === clientId)
      .sort((a, b) => new Date(a.date) - new Date(b.date));
  }

  recordPerformanceMetric(metricData) {
    const id = `perf-${Date.now()}-${Math.random().toString(36).substr(2, 4)}`;
    const newMetric = {
      id,
      ...metricData,
      createdAt: new Date().toISOString()
    };
    this.data.performanceMetrics.push(newMetric);
    this.save();
    return newMetric;
  }

  // --- Progress Photos ---
  getProgressPhotos(clientId) {
    return this.data.progressPhotos
      .filter(p => p.clientId === clientId)
      .sort((a, b) => new Date(b.date) - new Date(a.date));
  }

  addProgressPhoto(photoData) {
    const id = `photo-${Date.now()}`;
    const newPhoto = {
      id,
      ...photoData,
      date: photoData.date || new Date().toISOString().split('T')[0],
      marketingConsent: photoData.marketingConsent !== undefined ? photoData.marketingConsent : false,
      createdAt: new Date().toISOString()
    };
    this.data.progressPhotos.push(newPhoto);

    this.addTimelineEvent(
      photoData.clientId,
      'photo_uploaded',
      'Progress Photo Added',
      `New ${newPhoto.category || 'front'} angle photo uploaded.`
    );

    this.save();
    return newPhoto;
  }

  deleteProgressPhoto(id) {
    this.data.progressPhotos = this.data.progressPhotos.filter(p => p.id !== id);
    this.save();
    return true;
  }

  // --- Notes ---
  getNotesByClient(clientId, isTrainer = false) {
    let notes = this.data.notes.filter(n => n.clientId === clientId);
    if (!isTrainer) {
      // Clients only see non-private notes
      notes = notes.filter(n => !n.isPrivateToTrainer);
    }
    return notes.sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt));
  }

  createNote(noteData) {
    const id = `note-${Date.now()}`;
    const newNote = {
      id,
      trainerId: 'user-trainer-1',
      ...noteData,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString()
    };
    this.data.notes.push(newNote);

    this.addTimelineEvent(
      newNote.clientId,
      'note_added',
      newNote.isPrivateToTrainer ? 'Private Trainer Note Added' : 'Coach Note Shared',
      newNote.title
    );

    this.save();
    return newNote;
  }

  deleteNote(id) {
    this.data.notes = this.data.notes.filter(n => n.id !== id);
    this.save();
    return true;
  }

  // --- Messages ---
  getMessagesByClient(clientId) {
    return this.data.messages
      .filter(m => m.clientId === clientId)
      .sort((a, b) => new Date(a.timestamp) - new Date(b.timestamp));
  }

  createMessage(msgData) {
    const id = `msg-${Date.now()}`;
    const newMsg = {
      id,
      ...msgData,
      isRead: false,
      timestamp: new Date().toISOString()
    };
    this.data.messages.push(newMsg);

    // Create notification for recipient
    if (newMsg.senderRole === 'client') {
      this.addNotification({
        userId: 'user-trainer-1',
        role: 'trainer',
        title: 'New Client Message',
        message: `${newMsg.clientName || 'Client'}: "${newMsg.text.slice(0, 50)}..."`,
        type: 'message',
        link: `/clients/${newMsg.clientId}?tab=messages`
      });
    } else {
      const user = this.data.users.find(u => u.clientId === newMsg.clientId);
      if (user) {
        this.addNotification({
          userId: user.id,
          role: 'client',
          title: 'Message from Coach Pushkar',
          message: newMsg.text.slice(0, 60),
          type: 'message',
          link: '/messages'
        });
      }
    }

    this.save();
    return newMsg;
  }

  markMessagesAsRead(clientId, currentRole) {
    let modified = false;
    this.data.messages.forEach(m => {
      if (m.clientId === clientId && m.senderRole !== currentRole && !m.isRead) {
        m.isRead = true;
        modified = true;
      }
    });
    if (modified) this.save();
    return true;
  }

  // --- Check-ins ---
  getCheckins(clientId = null) {
    let checkins = [...this.data.checkins];
    if (clientId) {
      checkins = checkins.filter(c => c.clientId === clientId);
    }
    return checkins.sort((a, b) => new Date(b.date) - new Date(a.date));
  }

  submitCheckin(checkinData) {
    const client = this.getClientById(checkinData.clientId);
    const id = `chk-${Date.now()}`;
    const newCheckin = {
      id,
      ...checkinData,
      clientName: client ? client.name : 'Client',
      status: 'pending',
      date: checkinData.date || new Date().toISOString().split('T')[0],
      createdAt: new Date().toISOString(),
      trainerFeedback: '',
      reviewedAt: null
    };
    this.data.checkins.push(newCheckin);

    if (client) {
      client.lastActivityDate = newCheckin.date;
      this.addTimelineEvent(
        client.id,
        'checkin_submitted',
        'Weekly Check-in Submitted',
        `Energy: ${newCheckin.responses.energyRating}/10, Sleep: ${newCheckin.responses.sleepHours} hrs.`
      );
      this.recalculateClientAdherence(client.id);
    }

    // Alert trainer
    this.addNotification({
      userId: 'user-trainer-1',
      role: 'trainer',
      title: 'Weekly Check-in Submitted',
      message: `${client ? client.name : 'A client'} just submitted their weekly check-in.`,
      type: 'checkin',
      link: `/clients/${checkinData.clientId}?tab=checkins`
    });

    this.save();
    return newCheckin;
  }

  reviewCheckin(id, feedback) {
    const chk = this.data.checkins.find(c => c.id === id);
    if (!chk) return null;
    chk.trainerFeedback = feedback;
    chk.status = 'reviewed';
    chk.reviewedAt = new Date().toISOString();

    const user = this.data.users.find(u => u.clientId === chk.clientId);
    if (user) {
      this.addNotification({
        userId: user.id,
        role: 'client',
        title: 'Check-in Reviewed by Coach',
        message: `Coach Pushkar left feedback on your weekly check-in: "${feedback.slice(0, 50)}..."`,
        type: 'checkin',
        link: '/checkin'
      });
    }

    this.save();
    return chk;
  }

  // --- Notifications ---
  getNotifications(userId) {
    return this.data.notifications
      .filter(n => n.userId === userId)
      .sort((a, b) => new Date(b.timestamp) - new Date(a.timestamp));
  }

  addNotification(notifData) {
    const id = `notif-${Date.now()}-${Math.random().toString(36).substr(2, 4)}`;
    const newNotif = {
      id,
      ...notifData,
      isRead: false,
      timestamp: new Date().toISOString()
    };
    this.data.notifications.unshift(newNotif);
    // Keep max 100 notifications
    if (this.data.notifications.length > 100) {
      this.data.notifications = this.data.notifications.slice(0, 100);
    }
    this.save();
    return newNotif;
  }

  markNotificationRead(id) {
    const notif = this.data.notifications.find(n => n.id === id);
    if (notif) {
      notif.isRead = true;
      this.save();
    }
    return notif;
  }

  markAllNotificationsRead(userId) {
    this.data.notifications.forEach(n => {
      if (n.userId === userId) n.isRead = true;
    });
    this.save();
    return true;
  }

  // --- Templates ---
  getTemplates(type = null) {
    if (type) {
      return this.data.templates.filter(t => t.type === type);
    }
    return this.data.templates;
  }

  createTemplate(templateData) {
    const id = `tpl-${Date.now()}`;
    const newTpl = { id, ...templateData, createdAt: new Date().toISOString() };
    this.data.templates.push(newTpl);
    this.save();
    return newTpl;
  }

  // --- Timeline ---
  getTimelineEvents(clientId) {
    return this.data.timelineEvents
      .filter(t => t.clientId === clientId)
      .sort((a, b) => new Date(b.timestamp) - new Date(a.timestamp));
  }

  addTimelineEvent(clientId, eventType, title, description) {
    const event = {
      id: `tl-${Date.now()}-${Math.random().toString(36).substr(2, 4)}`,
      clientId,
      eventType,
      title,
      description,
      timestamp: new Date().toISOString()
    };
    this.data.timelineEvents.unshift(event);
    return event;
  }

  // --- Adherence & Radar Calculation ---
  recalculateClientAdherence(clientId) {
    const client = this.getClientById(clientId);
    if (!client) return;

    // Workout adherence
    const workouts = this.data.workoutLogs.filter(w => w.clientId === clientId);
    const wAdh = Math.min(100, Math.max(20, workouts.length >= 3 ? 92 : workouts.length * 28));

    // Nutrition adherence
    const nutrition = this.data.nutritionLogs.filter(n => n.clientId === clientId);
    const nAdh = Math.min(100, Math.max(15, nutrition.length >= 2 ? 88 : nutrition.length * 30));

    // Attendance
    const sessions = this.data.sessions.filter(s => s.clientId === clientId);
    const completed = sessions.filter(s => s.status === 'completed').length;
    const missed = sessions.filter(s => s.status === 'no-show').length;
    const totalAtt = completed + missed;
    const sAtt = totalAtt > 0 ? Math.round((completed / totalAtt) * 100) : 100;

    // Checkin
    const checkins = this.data.checkins.filter(c => c.clientId === clientId);
    const cAdh = checkins.length > 0 ? 90 : 60;

    const weightedScore = Math.round(wAdh * 0.35 + nAdh * 0.25 + sAtt * 0.25 + cAdh * 0.15);
    client.adherenceScore = weightedScore;
    client.workoutAdherence = wAdh;
    client.nutritionAdherence = nAdh;
    client.sessionAttendance = sAtt;
    client.checkinAdherence = cAdh;

    if (weightedScore >= 80) client.adherenceStatus = 'Excellent';
    else if (weightedScore >= 65) client.adherenceStatus = 'Good';
    else client.adherenceStatus = 'Needs Attention';
  }

  // --- Trainer Dashboard Aggregate Analytics ---
  getDashboardAnalytics(dateRange = 'this_month') {
    const clients = this.data.clients.filter(c => c.status !== 'archived');
    const activeClients = clients.filter(c => c.status === 'active');
    const newClients = clients.filter(c => c.status === 'onboarding' || new Date(c.startDate) > new Date(Date.now() - 30*24*3600*1000));
    
    // Sessions today
    const todayStr = new Date().toISOString().split('T')[0];
    const sessionsToday = this.data.sessions.filter(s => s.date === todayStr);
    const sessionsCompletedWeek = this.data.sessions.filter(s => s.status === 'completed');

    // Payments
    const pendingPayments = this.data.payments.filter(p => p.status === 'due');
    const overduePayments = this.data.payments.filter(p => p.status === 'overdue');

    // Revenue
    const currentMonthRevenue = this.data.payments
      .filter(p => p.status === 'paid')
      .reduce((sum, p) => sum + Number(p.amount || 0), 0);

    const projectedMRR = activeClients.reduce((sum, c) => sum + Number(c.monthlyPrice || 0), 0);

    // Needs attention radar items
    const needsAttentionList = [];
    clients.forEach(c => {
      const reasons = [];
      if (c.paymentStatus === 'overdue') {
        reasons.push('Payment overdue');
      }
      if (c.adherenceScore < 60) {
        reasons.push(`Low adherence score (${c.adherenceScore}%)`);
      }
      if (c.sessionsMissed > 0) {
        reasons.push(`${c.sessionsMissed} missed session(s)`);
      }
      if (c.lastActivityDate) {
        const daysInactive = Math.floor((Date.now() - new Date(c.lastActivityDate).getTime()) / (1000*3600*24));
        if (daysInactive >= 3) {
          reasons.push(`Inactive for ${daysInactive} days`);
        }
      }
      if (reasons.length > 0) {
        needsAttentionList.push({
          clientId: c.id,
          name: c.name,
          avatar: c.avatar,
          currentGoal: c.currentGoal,
          adherenceScore: c.adherenceScore,
          paymentStatus: c.paymentStatus,
          reasons
        });
      }
    });

    return {
      activeClientsCount: activeClients.length,
      totalClientsCount: clients.length,
      newClientsCount: newClients.length,
      sessionsScheduledToday: sessionsToday.length,
      sessionsCompletedWeek: sessionsCompletedWeek.length,
      pendingPaymentsTotal: pendingPayments.reduce((s, p) => s + Number(p.amount), 0),
      overduePaymentsTotal: overduePayments.reduce((s, p) => s + Number(p.amount), 0),
      currentMonthRevenue,
      projectedMRR,
      needsAttentionList,
      recentActivity: this.data.timelineEvents.slice(0, 10),
      acquisitionBreakdown: {
        Instagram: clients.filter(c => c.acquisitionSource === 'Instagram').length,
        Referral: clients.filter(c => c.acquisitionSource === 'Referral').length,
        Website: clients.filter(c => c.acquisitionSource === 'Website').length,
        WhatsApp: clients.filter(c => c.acquisitionSource === 'WhatsApp').length,
        Existing: clients.filter(c => c.acquisitionSource === 'Existing client').length,
        Other: clients.filter(c => !['Instagram', 'Referral', 'Website', 'WhatsApp', 'Existing client'].includes(c.acquisitionSource)).length
      }
    };
  }
}

export const db = new Database();
