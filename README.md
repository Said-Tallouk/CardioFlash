# Remote Heart Monitoring System

Mobile PWA for cardiac measurement via PPG (photoplethysmography) — no build step, no framework, no package manager.

---

## Architecture

![Architecture diagram](docs/architecture.svg)

### Data exported per measurement

| Field | Description |
|---|---|
| `bpm` | Average heart rate |
| `meanIBI_ms` | Mean inter-beat interval |
| `rmssd_ms` | Root mean square of successive differences (HRV) |
| `sdnn_ms` | Standard deviation of IBIs (HRV) |
| `signalQuality` | % of IBIs within ±20% of median IBI |
| `peakCount` | Number of detected heartbeats |
| `duration_s` | Effective analysed duration |
| `firebaseId` | Firestore document ID (set after cloud save) |

---

## Lancer le projet en local

### Prérequis

- [Node.js](https://nodejs.org/) installé (pour `npx`)
- Un téléphone Android sur le même réseau Wi-Fi que le PC (pour tester la caméra)

### Étapes

**1. Décompresser** le dossier ZIP dans l'emplacement de votre choix

**2. Ouvrir un terminal dans le dossier du projet**

```bash
cd C:\chemin\vers\CardioFlasheMobile
```

> Important : le serveur doit être lancé depuis l'intérieur du dossier `CardioFlasheMobile`, sinon il sert le mauvais répertoire.

**3. Lancer un serveur local**

```bash
npx serve . -p 8080
```

Autres options si `serve` ne fonctionne pas :

```bash
npx http-server . -p 8080
```

**3. Ouvrir dans le navigateur**

- Sur PC : [http://localhost:8080](http://localhost:8080)
- Sur téléphone (même Wi-Fi) : `http://192.168.X.X:8080`  
  → Trouver l'IP du PC avec `ipconfig` (Windows) ou `ip a` (Linux/Mac)

> La caméra et le flash peuvent refuser les connexions HTTP non-sécurisées sur certains téléphones Android. Utiliser Vercel pour les vrais tests mobiles.

---

## Déployer sur Vercel (accès HTTPS mobile)

Le projet est déjà connecté à Vercel (`cardio-flashe-mobile`). Chaque `push` sur `master` déclenche un déploiement automatique.

**Premier déploiement (configuration initiale) :**

```bash
npx vercel login
npx vercel
```

Répondre aux questions :
- Framework Preset : `Other`
- Root directory : `.` (Entrée)

**Déploiements suivants :**

```bash
git add .
git commit -m "description du changement"
git push origin master
```

Vercel redéploie automatiquement. L'URL HTTPS s'ouvre directement sur mobile — caméra et flash fonctionnent.

---

## Utiliser l'application

1. Entrer un **ID participant** (ex : `P001`)
2. Choisir le **moment** : Matin / Midi / Soir
3. Appuyer sur **Démarrer la mesure**
4. Placer le **doigt sur la caméra arrière et le flash**
5. Rester immobile pendant **60 secondes**
6. À la fin, les résultats apparaissent (BPM, RMSSD, SDNN, qualité du signal)
7. **Enregistrer sur Firebase** et/ou **Exporter en CSV**

---

## Cache du Service Worker

Si les modifications de code n'apparaissent pas après un rechargement :

- Chrome DevTools → Application → Service Workers → **Skip waiting**
- Ou : `Ctrl + Shift + R` (rechargement forcé)

---

## Structure des fichiers

```
index.html          — 3 écrans (setup / measure / results) gérés par la classe .active
app.js              — Classe CardioApp : caméra, boucle de capture, UI, stockage
ppg.js              — Classe PPGProcessor : traitement du signal (aucun accès DOM)
firebase-config.js  — Initialisation Firebase + export saveMeasurement()
sw.js               — Service worker : cache statique, réseau pour Firebase
style.css           — Tous les styles
manifest.json       — Manifeste PWA
```

---

## Données exportées (CSV)

| Colonne | Description |
|---|---|
| `participantId` | ID saisi par l'utilisateur |
| `session` | morning / noon / evening |
| `date` / `time` | Date et heure de la mesure |
| `bpm` | Fréquence cardiaque moyenne |
| `meanIBI_ms` | Intervalle inter-battements moyen |
| `rmssd_ms` | RMSSD (variabilité cardiaque) |
| `sdnn_ms` | SDNN (variabilité cardiaque) |
| `signalQuality` | % d'IBIs dans ±20 % de la médiane |
| `peakCount` | Nombre de battements détectés |
| `duration_s` | Durée effective analysée |
| `firebaseId` | ID Firestore si sauvegardé en ligne |
