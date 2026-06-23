import { fileURLToPath } from 'url';
import { dirname, join } from 'path';
import fs from 'fs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

// Create data directory if it doesn't exist
const dataDir = join(__dirname, '..', 'data');
if (!fs.existsSync(dataDir)) {
  fs.mkdirSync(dataDir, { recursive: true });
}

// File paths
const files = {
  users: join(dataDir, 'users.json'),
  notifications: join(dataDir, 'notifications.json'),
  patientAssignments: join(dataDir, 'patientAssignments.json'),
  patientLogs: join(dataDir, 'patientLogs.json'),
  rooms: join(dataDir, 'rooms.json'),
  logbook: join(dataDir, 'logbook.json'),
  doctorSessions: join(dataDir, 'doctorSessions.json'),
  clinicalFiles: join(dataDir, 'clinicalFiles.json'),
  nutritionistPlans: join(dataDir, 'nutritionistPlans.json'),
  coachPrograms: join(dataDir, 'coachPrograms.json'),
  foodDatabase: join(dataDir, 'foodDatabase.json'),
  nutritionistRecommendations: join(dataDir, 'nutritionistRecommendations.json'),
  nutritionistReports: join(dataDir, 'nutritionistReports.json'),
  coachReports: join(dataDir, 'coachReports.json'),
  healthRecords: join(dataDir, 'healthRecords.json'),
  userSettings: join(dataDir, 'userSettings.json'),
  medications: join(dataDir, 'medications.json'),
  reminders: join(dataDir, 'reminders.json'),
  appointments: join(dataDir, 'appointments.json')
};

// Helper function to read JSON file
export function readData(fileName) {
  try {
    const filePath = files[fileName];
    if (!fs.existsSync(filePath)) {
      return getDefaultData(fileName);
    }
    const data = fs.readFileSync(filePath, 'utf8');
    return JSON.parse(data);
  } catch (error) {
    console.error(`Error reading ${fileName}:`, error);
    return getDefaultData(fileName);
  }
}

// Helper function to write JSON file
export function writeData(fileName, data) {
  try {
    const filePath = files[fileName];
    fs.writeFileSync(filePath, JSON.stringify(data, null, 2), 'utf8');
    return true;
  } catch (error) {
    console.error(`Error writing ${fileName}:`, error);
    return false;
  }
}

// Get default empty data structure
function getDefaultData(fileName) {
  switch (fileName) {
    case 'users':
      return [];
    case 'notifications':
      return [];
    case 'patientAssignments':
      return [];
    case 'patientLogs':
      return {};
    case 'rooms':
      return [];
    case 'logbook':
      return {};
    case 'doctorSessions':
      return [];
    case 'clinicalFiles':
      return [];
    case 'nutritionistPlans':
      return [];
    case 'coachPrograms':
      return [];
    case 'foodDatabase':
      return [];
    case 'nutritionistRecommendations':
      return [];
    case 'nutritionistReports':
      return [];
    case 'coachReports':
      return [];
    case 'healthRecords':
      return {};
    case 'userSettings':
      return {};
    case 'medications':
      return {};
    case 'reminders':
      return {};
    case 'appointments':
      return {};
    default:
      return null;
  }
}

// Load all data
export function loadAllData() {
  return {
    users: readData('users'),
    notifications: readData('notifications'),
    patientAssignments: readData('patientAssignments'),
    patientLogs: readData('patientLogs'),
    rooms: readData('rooms'),
    logbook: readData('logbook'),
    doctorSessions: readData('doctorSessions'),
    clinicalFiles: readData('clinicalFiles'),
    nutritionistPlans: readData('nutritionistPlans'),
    coachPrograms: readData('coachPrograms'),
    foodDatabase: readData('foodDatabase'),
    nutritionistRecommendations: readData('nutritionistRecommendations'),
    healthRecords: readData('healthRecords'),
    userSettings: readData('userSettings')
  };
}

