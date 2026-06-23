import { Router } from 'express';
import { readData, writeData } from './dataStorage.js';

const router = Router();

// Persistent storage - loaded from JSON files
// Shape: { email, password, name, role, profileComplete, ... }
let users = readData('users');

// Notifications for professionals when patients register
// Shape: { id, patientEmail, patientName, ts, type: 'new_patient', status: 'pending' }
let notifications = readData('notifications');

// Patient-professional relationships
// Shape: { patientEmail, professionalEmail, professionalRole, ts, status: 'accepted' }
let patientAssignments = readData('patientAssignments');

// Helper function to save data
function saveData() {
  writeData('users', users);
  writeData('notifications', notifications);
  writeData('patientAssignments', patientAssignments);
}

const allowedSignupRoles = ['patient', 'doctor', 'nutritionist', 'coach'];

// Helper: Create notifications for new patient
function notifyProfessionals(patientEmail, patientName) {
  // Reload users and notifications to ensure we have the latest data
  users = readData('users');
  notifications = readData('notifications');
  
  const professionalRoles = ['doctor', 'nutritionist', 'coach'];
  const professionals = users.filter(u => professionalRoles.includes(u.role) && u.profileComplete);
  
  console.log(`Notifying ${professionals.length} professionals about patient ${patientEmail}`);
  
  professionals.forEach(prof => {
    // Check if notification already exists to avoid duplicates
    const exists = notifications.some(
      n => n.patientEmail.toLowerCase() === patientEmail.toLowerCase() &&
           n.professionalEmail.toLowerCase() === prof.email.toLowerCase() &&
           n.status === 'pending'
    );
    
    if (!exists) {
      const maxId = notifications.length > 0 ? Math.max(...notifications.map(n => n.id || 0)) : 0;
      notifications.push({
        id: maxId + 1,
        patientEmail,
        patientName,
        professionalEmail: prof.email,
        professionalRole: prof.role,
        ts: new Date().toISOString(),
        type: 'new_patient',
        status: 'pending'
      });
    }
  });
  
  if (professionals.length > 0) {
    saveData(); // Save notifications to file
    console.log(`Created ${notifications.length} total notifications`);
  }
}

router.post('/register', (req, res) => {
  try {
    // Reload users from file to ensure we have the latest data
    users = readData('users');
    
    const { email, password, name, role } = req.body || {};
    if (!email || !password || !name || !role) {
      return res.status(400).json({ error: 'Missing required fields' });
    }
    if (!allowedSignupRoles.includes(role)) {
      return res.status(400).json({ error: 'Role not allowed to register' });
    }
    const exists = users.some((u) => u.email.toLowerCase() === String(email).toLowerCase());
    if (exists) {
      return res.status(409).json({ error: 'Email already registered' });
    }

    // Patient-specific fields
    let userData = { email, password, name, role, profileComplete: false };

    if (role === 'patient') {
      const { diabetesType, diabetesStartDate, diagnosisDate, age } = req.body || {};
      userData.patientInfo = {
        diabetesType: diabetesType || null,
        diabetesStartDate: diabetesStartDate || null,
        diagnosisDate: diagnosisDate || null,
        age: age ? Number(age) : null
      };
      // Mark as complete only if all required fields are provided
      userData.profileComplete = !!(diabetesType && diabetesStartDate && diagnosisDate && age);
    } else {
      // Professional fields (doctor, nutritionist, coach)
      const { licenseNumber, specialization, licenseDocument } = req.body || {};
      userData.professionalInfo = {
        licenseNumber: licenseNumber || null,
        specialization: specialization || null,
        licenseDocument: licenseDocument || null // In production, this would be a file URL
      };
      // Professionals need to complete profile before they can accept patients
      userData.profileComplete = false; // Will be set to true after admin approval or auto-approval
    }

    users.push(userData);
    saveData(); // Save to file

    // If patient registration is complete, notify professionals
    if (role === 'patient' && userData.profileComplete) {
      notifyProfessionals(email, name);
    }

    return res.status(201).json({
      message: 'Registered successfully',
      user: { 
        email, 
        name, 
        role, 
        profileComplete: userData.profileComplete,
        profileImage: userData.profileImage || null
      },
      requiresProfileCompletion: !userData.profileComplete
    });
  } catch (error) {
    console.error('Registration error:', error);
    return res.status(500).json({ error: 'Internal server error', details: error.message });
  }
});

router.post('/login', (req, res) => {
  const { email, password, role } = req.body || {};
  if (!email || !password || !role) {
    return res.status(400).json({ error: 'Missing required fields' });
  }

  if (role === 'admin') {
    const adminEmail = process.env.ADMIN_EMAIL || 'admin@example.com';
    const adminPassword = process.env.ADMIN_PASSWORD || 'admin123';
    if (email === adminEmail && password === adminPassword) {
      return res.json({ token: 'demo-token-admin', user: { email, role: 'admin', name: 'Administrator', profileComplete: true } });
    }
    return res.status(401).json({ error: 'Invalid admin credentials' });
  }

  // Reload users from file to ensure we have the latest data
  users = readData('users');
  
  const user = users.find((u) => u.email.toLowerCase() === String(email).toLowerCase() && u.role === role);
  if (!user || user.password !== password) {
    return res.status(401).json({ error: 'Invalid credentials' });
  }
  return res.json({
    token: 'demo-token-user',
    user: {
      email: user.email,
      role: user.role,
      name: user.name,
      profileComplete: user.profileComplete || false,
      profileImage: user.profileImage || null
    },
    requiresProfileCompletion: !user.profileComplete
  });
});

// Update profile for incomplete registrations
router.put('/profile', (req, res) => {
  // Reload users from file to ensure we have the latest data
  users = readData('users');
  
  const { email, role } = req.body || {};
  if (!email || !role) {
    return res.status(400).json({ error: 'Missing email or role' });
  }

  // Try to find user by email first (more flexible)
  let user = users.find((u) => u.email.toLowerCase() === String(email).toLowerCase() && u.role === role);
  
  // If not found with role, try to find by email only (in case role mismatch in frontend)
  if (!user) {
    user = users.find((u) => u.email.toLowerCase() === String(email).toLowerCase());
    // If found but role doesn't match, use the actual role from database
    if (user && user.role !== role) {
      console.warn(`Role mismatch: user has role "${user.role}" but request has "${role}". Using "${user.role}"`);
      role = user.role; // Use the correct role from database
    }
  }
  
  if (!user) {
    console.error(`User not found: email=${email}, role=${role}, total users=${users.length}`);
    console.error('Available users:', users.map(u => ({ email: u.email, role: u.role })));
    return res.status(404).json({ error: 'User not found' });
  }

  if (role === 'patient') {
    const { diabetesType, diabetesStartDate, diagnosisDate, age } = req.body || {};
    if (!diabetesType || !diabetesStartDate || !diagnosisDate || !age) {
      return res.status(400).json({ error: 'Missing required patient fields' });
    }
    user.patientInfo = {
      diabetesType,
      diabetesStartDate,
      diagnosisDate,
      age: Number(age)
    };
    user.profileComplete = true;
    // Notify professionals when patient completes profile
    notifyProfessionals(user.email, user.name);
  } else {
    // Professional update
    const { licenseNumber, specialization, licenseDocument } = req.body || {};
    if (!licenseNumber || !specialization) {
      return res.status(400).json({ error: 'Missing required professional fields' });
    }
    user.professionalInfo = {
      licenseNumber,
      specialization,
      licenseDocument: licenseDocument || null
    };
    user.profileComplete = true; // Auto-approve for demo. In production, require admin approval
  }

  saveData(); // Save to file

  return res.json({
    message: 'Profile updated successfully',
    user: {
      email: user.email,
      role: user.role,
      name: user.name,
      profileComplete: user.profileComplete,
      profileImage: user.profileImage || null
    }
  });
});

// Update user name (simple update)
router.put('/profile/name', (req, res) => {
  // Reload users from file to ensure we have the latest data
  users = readData('users');
  
  const { email, name } = req.body || {};
  if (!email || !name) {
    return res.status(400).json({ error: 'Missing email or name' });
  }
  
  const user = users.find((u) => u.email.toLowerCase() === String(email).toLowerCase());
  if (!user) {
    return res.status(404).json({ error: 'User not found' });
  }
  
  user.name = String(name).trim();
  saveData(); // Save to file
  
  return res.json({
    message: 'Name updated successfully',
    user: {
      email: user.email,
      role: user.role,
      name: user.name,
      profileComplete: user.profileComplete,
      profileImage: user.profileImage || null,
      patientInfo: user.patientInfo || null,
      professionalInfo: user.professionalInfo || null
    }
  });
});

// Change password
router.put('/change-password', (req, res) => {
  // Reload users from file to ensure we have the latest data
  users = readData('users');
  
  const { email, currentPassword, newPassword } = req.body || {};
  if (!email || !currentPassword || !newPassword) {
    return res.status(400).json({ error: 'Missing required fields' });
  }
  
  if (newPassword.length < 6) {
    return res.status(400).json({ error: 'Password must be at least 6 characters' });
  }
  
  const user = users.find((u) => u.email.toLowerCase() === String(email).toLowerCase());
  if (!user) {
    return res.status(404).json({ error: 'User not found' });
  }
  
  // Verify current password
  if (user.password !== currentPassword) {
    return res.status(401).json({ error: 'Current password is incorrect' });
  }
  
  // Update password
  user.password = newPassword;
  saveData(); // Save to file
  
  return res.json({
    message: 'Password changed successfully'
  });
});

// Get notifications for a professional
router.get('/notifications', (req, res) => {
  // Reload notifications from file to ensure we have the latest data
  notifications = readData('notifications');
  
  const { professionalEmail } = req.query || {};
  if (!professionalEmail) {
    return res.status(400).json({ error: 'Missing professionalEmail' });
  }
  
  const pending = notifications.filter(
    n => n.professionalEmail.toLowerCase() === String(professionalEmail).toLowerCase() && n.status === 'pending'
  );
  
  console.log(`Found ${pending.length} pending notifications for ${professionalEmail} (out of ${notifications.length} total)`);
  
  return res.json(pending);
});

// Accept patient (professional accepts a patient)
router.post('/accept-patient', (req, res) => {
  // Reload data from files to ensure we have the latest data
  users = readData('users');
  notifications = readData('notifications');
  patientAssignments = readData('patientAssignments');
  
  const { professionalEmail, patientEmail } = req.body || {};
  if (!professionalEmail || !patientEmail) {
    return res.status(400).json({ error: 'Missing required fields' });
  }

  const professional = users.find(u => u.email.toLowerCase() === String(professionalEmail).toLowerCase());
  if (!professional || !['doctor', 'nutritionist', 'coach'].includes(professional.role)) {
    return res.status(403).json({ error: 'Invalid professional' });
  }

  const patient = users.find(u => u.email.toLowerCase() === String(patientEmail).toLowerCase() && u.role === 'patient');
  if (!patient) {
    return res.status(404).json({ error: 'Patient not found' });
  }

  // Check if patient already assigned to another professional of same role
  const existing = patientAssignments.find(
    pa => pa.patientEmail.toLowerCase() === String(patientEmail).toLowerCase() &&
      pa.professionalRole === professional.role
  );

  if (existing) {
    // Remove existing assignment
    const idx = patientAssignments.findIndex(pa => pa === existing);
    if (idx >= 0) patientAssignments.splice(idx, 1);
  }

  // Create new assignment
  patientAssignments.push({
    patientEmail,
    professionalEmail,
    professionalRole: professional.role,
    ts: new Date().toISOString(),
    status: 'accepted'
  });

  // Cancel all pending notifications for this patient from this role type
  notifications.forEach(n => {
    if (n.patientEmail.toLowerCase() === String(patientEmail).toLowerCase() &&
      n.professionalRole === professional.role &&
      n.status === 'pending') {
      n.status = 'cancelled';
    }
  });

  // Mark the notification for this specific professional as accepted
  const thisNotification = notifications.find(
    n => n.patientEmail.toLowerCase() === String(patientEmail).toLowerCase() &&
      n.professionalEmail.toLowerCase() === String(professionalEmail).toLowerCase() &&
      n.status === 'pending'
  );
  if (thisNotification) {
    thisNotification.status = 'accepted';
  }

  saveData(); // Save to file

  return res.json({
    message: 'Patient accepted successfully',
    assignment: {
      patientEmail,
      professionalEmail,
      professionalRole: professional.role
    }
  });
});

// Get patients for a professional
router.get('/patients', (req, res) => {
  // Reload data from files to ensure we have the latest data
  users = readData('users');
  patientAssignments = readData('patientAssignments');
  
  const { professionalEmail } = req.query || {};
  if (!professionalEmail) {
    return res.status(400).json({ error: 'Missing professionalEmail' });
  }

  const assignments = patientAssignments.filter(
    pa => pa.professionalEmail.toLowerCase() === String(professionalEmail).toLowerCase() &&
      pa.status === 'accepted'
  );

  const patientList = assignments.map(pa => {
    const patient = users.find(u => u.email.toLowerCase() === pa.patientEmail.toLowerCase());
    return patient ? {
      email: patient.email,
      name: patient.name,
      patientInfo: patient.patientInfo,
      assignedAt: pa.ts
    } : null;
  }).filter(Boolean);

  console.log(`Found ${patientList.length} accepted patients for ${professionalEmail} (out of ${assignments.length} assignments)`);

  return res.json(patientList);
});

// Export data for use in other modules (if needed)
export { users, notifications, patientAssignments };

export default router;


