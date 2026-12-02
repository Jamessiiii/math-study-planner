# Synchronisation de l'app Mac — correspondance avec le modèle cloud

Complète [`SYNC.md`](SYNC.md) (modèle Firestore partagé PWA / MCP). L'app Mac (SwiftUI,
`macOS/`, snapshot `planner.json` schéma 6) rejoint le même compte et les mêmes documents
`users/{uid}/state/*`, **sans SDK Firebase** (Command Line Tools seulement) : Identity Toolkit,
Secure Token et Firestore en REST.

## 1. Principes

- `planner.json` reste la source locale ; son schéma ne change pas (6). L'état de
  synchronisation vit à côté, dans `planner.sync.json` (ombre par entrée + table des
  identifiants), et le jeton de rafraîchissement dans le Trousseau macOS.
- Même sémantique que la PWA : entrées `{v, t, d, by:"mac"}`, fusion clé par clé par `t`,
  pierres tombales, écriture au champ `entries.<clé>`, `updatedAt = REQUEST_TIME`, `rev`,
  commit conditionné à `updateTime`.
- **Projection** : chaque entrée cloud n'est comparée que sur les champs que le Mac
  comprend. Pour écrire, le Mac superpose sa projection à la dernière valeur cloud connue :
  les champs que seule la PWA utilise (`reviewCount`, `notes`, `slotsByDomain` des autres
  matières, `lastCompletedAt`…) sont conservés, et il n'y a pas d'aller-retour sans fin.
- Hors connexion, ou sans compte, l'app se comporte exactement comme aujourd'hui.

## 2. Correspondance

| Mac (schéma 6) | Cloud | Règle |
|---|---|---|
| `chapters[id]` statut `todo/inProgress/done/review` | `progress[id].status` `todo/active/done/review` | `inProgress ↔ active` |
| `chapters.mastery` 0-4 | `progress.mastery` | identique |
| `chapters.completedAt` (conservé hors « Fait ») | `completedAt` si `done`, sinon `lastCompletedAt` | Mac → cloud : `done` → `completedAt = lastCompletedAt = date` ; sinon `lastCompletedAt = date`, pas de `completedAt`. Cloud → Mac : `completedAt ?? lastCompletedAt` |
| `chapters.lastReviewedAt`, `updatedAt` | idem (ISO 8601) | dates Swift ↔ ISO |
| chapitres hors catalogue PWA (`ps-ai-09…25`, 6) | `progress[id]` | envoyés ; ignorés par la PWA |
| `weekPlans[A/B]` | `settings.weekA/weekB` | jour : `isEnabled ↔ enabled`, `domainRawValue ↔ domainId`, `courseSlots ↔ slotsByDomain[domainId]` (+ `slots`), `sportSlots ↔ sportSlots` ; minutes ↔ `HH:MM` ; `activityTypeRawValue` nil/`bike` ↔ `activityType` `sport`/`bike` |
| `sessions` des semaines de l'horizon (semaine courante + 2), non commencées | `overrides[lundi]` | voir §3 |
| `sessions.isWorked/workedMinutes` + activité `sessionWorked/sportWorked` | `activity[sessionId]` | `sessionId = <date>-<jour>-<slotId>` ; minutes = `workedMinutes` ; `topicId = chapterID` |
| `activities` `chapterStatus` / `review` | `history[mac-<uuid>]` (`type` `status`/`review`) | ajout seulement ; l'historique PWA (`status`, `review`) est importé en `StudyActivity` |
| — | `settings.weeklyGoals`, `templates`, `settings.slots` | non gérés par le Mac ; jamais modifiés par lui |
| `studyExecutions`, `activeStudySession`, `sessions.notes`, titre libre d'une séance | — | **restent locaux** (chronomètre, notes) ; seules les minutes travaillées partent dans `activity` |

## 3. Séances datées ↔ overrides

- Identité d'une séance : `(date, slotId)`. Séance générée → `generatedSlotID` (identifiants
  des créneaux A/B partagés après synchronisation). Séance créée à la main sur le Mac →
  `mac-<8 premiers caractères de l'UUID>`. La table `planner.sync.json` mémorise
  l'association UUID ↔ `sessionId`.
- Mac → cloud : pour chaque semaine de l'horizon, la projection « jours → cours/activités »
  des séances du Mac est comparée à la semaine résolue par le cloud (override, sinon semaine
  type, sinon copie de S-2, comme la PWA). Si elle diffère, le Mac écrit l'override de ce
  lundi.
- Cloud → Mac : pour chaque semaine de l'horizon, les séances **non travaillées, non
  commencées et non actives** sont remplacées par la semaine résolue du cloud (mêmes
  `slotId`, donc mêmes UUID réutilisés quand ils existent). Les séances travaillées, en cours
  ou passées ne sont jamais supprimées.
- Semaines passées : pas de synchronisation du planning (verrouillées des deux côtés) ;
  seul l'état « travaillé » (`activity`) circule.

## 4. Conflits et première synchronisation

- Même entrée modifiée des deux côtés : le `t` le plus récent gagne (horloge de l'appareil).
- Première connexion du Mac : copie horodatée `planner.backup-<date>.json` (snapshot complet,
  donc aussi les `weekPlans` du Mac), puis fusion idempotente. Les chapitres sont départagés
  par leur `updatedAt`. **Planning A/B : le cloud (téléphone) fait foi** (décision de Lou du
  2026-12-01) ; si le cloud n'a pas encore de semaine type, celle du Mac est envoyée.
  L'historique et les séances travaillées sont réunis (union).
- Ensuite, fusion à trois voies par entrée : l'ombre mémorise la dernière projection locale
  **et** la dernière projection cloud. Seul le Mac a changé → envoi ; seul le cloud a changé
  → application au Mac ; les deux → le Mac gagne (modification la plus récente sur cet
  appareil) ; projections identiques → rien. Les différences irréductibles (séances passées
  verrouillées) ne provoquent donc pas d'écriture.
- Une entrée supprimée dans le cloud (pierre tombale) supprime localement uniquement ce qui
  peut l'être (séance non commencée) ; le reste est conservé et ré-envoyé.

## 5. Authentification

- Google : OAuth « application de bureau » (navigateur, redirection loopback
  `http://127.0.0.1:<port>`, PKCE) → `id_token` → `accounts:signInWithIdp` → jeton Firebase.
  Nécessite un client OAuth de type **Bureau** dans le projet `math-planner-lhwe`.
- Tests : `accounts:signInWithPassword` (compte `pwa-sync-test`).
- Rafraîchissement : `securetoken.googleapis.com/v1/token`. Jeton de rafraîchissement dans le
  Trousseau (`com.mathstudyplanner.sync`), jamais dans un fichier.
- Les règles Firestore s'appliquent (accès limité à l'uid connecté).
