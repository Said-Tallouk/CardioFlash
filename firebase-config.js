import { initializeApp }                    from 'https://www.gstatic.com/firebasejs/10.12.0/firebase-app.js';
import { getFirestore, collection, addDoc } from 'https://www.gstatic.com/firebasejs/10.12.0/firebase-firestore.js';

const FIREBASE_CONFIG = {
  apiKey:            'AIzaSyAsN0I5vEhBBnyKUejO_BRxF0jfsPiZdU4',
  authDomain:        'electric-signal-386710.firebaseapp.com',
  projectId:         'electric-signal-386710',
  storageBucket:     'electric-signal-386710.firebasestorage.app',
  messagingSenderId: '724129965838',
  appId:             '1:724129965838:web:276632028410ce2126595f'
};

let _db = null;
let _configured = false;

try {
  const app = initializeApp(FIREBASE_CONFIG);
  _db = getFirestore(app);
  _configured = true;
} catch (e) {
  console.warn('[Firebase] Init failed:', e.message);
}

export async function saveMeasurement(data) {
  if (!_configured || !_db) {
    throw new Error('Firebase non configuré.');
  }

  const timeout = new Promise((_, reject) =>
    setTimeout(() => reject(new Error('Timeout — vérifiez que Firestore est activé dans la console Firebase')), 10000)
  );

  const write = addDoc(collection(_db, 'measurements'), {
    ...data,
    appVersion: '1.0.0',
    recordedAt: new Date().toISOString()
  });

  const docRef = await Promise.race([write, timeout]);
  return docRef.id;
}

export const isFirebaseConfigured = _configured;
