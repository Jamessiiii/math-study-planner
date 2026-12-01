# Synchronisation cloud — Math Study Planner

Référence du modèle de données partagé par la PWA (`sync.js`) et les futurs clients
(serveur MCP, app Mac). Projet Firebase : `math-planner-lhwe` (formule Spark, Firestore
`(default)` en `nam5`). La logique pure de fusion est dans `sync-core.js` ; ses tests sont
dans `tests/sync-core.test.mjs`.

## 1. Principes

- **Le localStorage reste la source de vérité locale.** La PWA fonctionne exactement comme
  avant sans connexion, sans compte ou si le SDK Firebase ne se charge pas.
- **Fusion clé par clé, par horodatage.** Chaque élément (un chapitre, une séance, une
  semaine de planning, un modèle…) est une *entrée* indépendante portant son horodatage
  `t`. Deux clients qui modifient des entrées différentes ne s'écrasent jamais. Sur la
  même entrée, le `t` le plus récent gagne (égalité : comparaison déterministe du JSON).
- **Pas de suppression silencieuse.** Une suppression est une pierre tombale (`d: true`),
  jamais un effacement de document. Les règles interdisent `delete` sur les documents.
- **Sauvegarde avant fusion.** Avant la première fusion d'un compte sur un appareil, la PWA
  enregistre une copie `math-study-planner-backup-v1` (voir §6).

## 2. Chemins Firestore

```
users/{uid}/state/progress    chapitres (statut, maîtrise, dates)
users/{uid}/state/activity    séances travaillées
users/{uid}/state/history     fil des actions (append-only, borné)
users/{uid}/state/settings    semaines types A/B, créneaux par défaut, objectifs hebdo
users/{uid}/state/overrides   semaines datées modifiées (une entrée par lundi)
users/{uid}/state/templates   modèles de semaine personnalisés
```

`uid` = identifiant Firebase Auth de l'utilisateur. Rien d'autre n'est lisible ni
inscriptible (`firestore.rules`).

## 3. Forme d'un document

```jsonc
{
  "schema": 3,                       // obligatoire, == 3
  "rev": 12,                         // compteur incrémenté à chaque écriture (FieldValue.increment(1))
  "updatedAt": <Timestamp serveur>,  // obligatoire, doit valoir request.time (serverTimestamp)
  "clientUpdatedAt": "2026-12-01T23:44:24.809Z", // ISO, informatif
  "entries": {
    "<clé>": {
      "v": <valeur JSON>,            // null si supprimée
      "t": 1796168666041,            // ms epoch du dernier changement de CETTE entrée
      "d": false,                    // true = pierre tombale (suppression)
      "by": "pwa"                    // auteur : "pwa", "mcp", "mac"…
    }
  }
}
```

Règles d'écriture pour tout client (MCP compris) :

1. **Écrire au niveau du champ** `entries.<clé>` (update avec field path / `updateMask`),
   jamais en remplaçant tout le document ni tout le map `entries`. Avec l'Admin SDK :
   `docRef.update(new FieldPath('entries', key), {...}, 'updatedAt', FieldValue.serverTimestamp(), 'rev', FieldValue.increment(1), 'schema', 3)`.
   Si le document n'existe pas encore : `set(..., { merge: true })`.
2. **Remplacer l'entrée entière** (`v` complet), pas un sous-champ de `v`.
3. `t` = `Date.now()` du client au moment du changement ; il doit être **strictement
   supérieur** au `t` actuel de l'entrée pour gagner (lire avant d'écrire, et utiliser
   `max(Date.now(), t_actuel + 1)`).
4. Supprimer = écrire `{ v: null, t, d: true, by }`. Ne jamais retirer la clé (sauf
   élagage de `history`, §5.3).
5. `updatedAt` = `serverTimestamp()` (les règles l'exigent pour les clients authentifiés ;
   l'Admin SDK contourne les règles mais doit garder la même forme).

## 4. Mappage localStorage v3 ↔ Firestore

Clés locales : `math-study-planner-state-v3` (= `{ progress, activity, history }`) et
`math-study-planner-state-v3:settings`.

| Document    | Clé d'entrée                  | Valeur `v` (source locale)                                   |
|-------------|-------------------------------|--------------------------------------------------------------|
| `progress`  | id de chapitre (`l1-01`, `info-15`…) | `state.progress[id]`                                   |
| `activity`  | `sessionId` (sinon `id`)      | élément de `state.activity`                                   |
| `history`   | `id` de l'événement (`hist-…`)| élément de `state.history`                                    |
| `settings`  | `weekA`, `weekB`              | `settings.planning.weeks.A` / `.B`                           |
| `settings`  | `slots`                       | `settings.planning.slots` (créneaux par défaut hérités)       |
| `settings`  | `weeklyGoals`                 | `settings.weeklyGoals`                                        |
| `overrides` | date du lundi `YYYY-MM-DD`    | `settings.planning.overrides[date]`                           |
| `templates` | `id` du modèle (`template-…`) | élément de `settings.customTemplates`                         |

**Non synchronisé (propre à chaque appareil)** : sélections d'interface
(`selectedDomainId`, `selectedBlockByDomain`, `selectedProgramByDomain`,
`selectedTopicByDomain`, `selectedSessionId`, `selectedProgrammingWeek`,
`selectedProgrammingOccurrence`, `selectedScheduleDay`, `programmingSubjectsOpen`),
sauvegardes automatiques `:backups`, et l'état de sync `:sync`.

## 5. Sémantique des valeurs

Domaines (`domainId`) : `maths` (Maths Sup, programmes `l1` → `l2` → `l3`), `proba`,
`info`. Le catalogue des chapitres est dans `data.js` (`window.STUDY_PROGRAM`) ; les ids de
chapitres sont stables et ne doivent jamais être renommés.

### 5.1 `progress` — un chapitre

```jsonc
{
  "status": "todo" | "active" | "done" | "review",  // absent = "todo"
  "mastery": 0..4,          // 0 Non évalué, 1 Lu, 2 Compris, 3 Exercices, 4 Maîtrise
  "updatedAt": "ISO",       // dernier changement de statut / revue
  "completedAt": "ISO",     // présent seulement si status == "done" (date du graphique)
  "lastCompletedAt": "ISO", // dernière validation, conservée si le chapitre est rouvert
  "lastReviewedAt": "ISO",  // bouton « Revu »
  "reviewCount": 3,
  "notes": "…"              // optionnel
}
```

Chaque domaine avance linéairement : le chapitre courant d'un domaine est le premier
chapitre non `done` dans l'ordre du catalogue ; tous les créneaux du domaine pointent dessus.

### 5.2 `activity` — une séance travaillée

```jsonc
{ "id": "act-1764632664810", "sessionId": "2026-12-01-tue-slot-1",
  "dateKey": "2026-12-01", "domainId": "maths", "topicId": "l1-01",
  "minutes": 90, "start": "09:00", "end": "10:30", "createdAt": "ISO" }
```

`sessionId` = `<date YYYY-MM-DD>-<jour mon..sun>-<id du créneau>` : une seule activité par
créneau (clé d'entrée). Décocher une séance = pierre tombale.

### 5.3 `history` — fil des actions

`{ id, type, createdAt, topicId, domainId, title, meta? }` avec `type` parmi `status`,
`mastery`, `review`, `activity`, `activity_removed`… L'appareil n'en garde que les 80 plus
récents ; une clé absente localement **n'est jamais** une suppression. Le document cloud est
élagué aux 200 entrées les plus récentes (seul cas où une clé est retirée).

### 5.4 Planning A/B (`settings.weekA`, `settings.weekB`)

- Les semaines alternent A/B selon le calendrier réel, en heure locale de l'appareil
  (`America/Guadeloupe` ; un client serveur doit utiliser ce fuseau explicitement) :
  semaine du lundi 2026-06-15 = **A**, puis alternance hebdomadaire
  (`floor((lundi - 2026-06-15) / 7 jours)` pair → A, impair → B).
- `weekA`/`weekB` sont les **semaines types**. Forme :

```jsonc
{
  "label": "Semaine A", "summary": "Maths Sup x2, Proba x2, Info x1",
  "days": [   // toujours 7 jours, ids mon..sun
    {
      "id": "mon", "label": "Lun", "longLabel": "Lundi",
      "enabled": true,                 // false = jour off
      "domainId": "maths",             // matière du jour
      "slots": [ { "id": "slot-1", "label": "Matin", "start": "09:00", "end": "12:30" } ],
      "slotsByDomain": {               // créneaux de cours mémorisés par matière (max 4/jour)
        "maths": [ … ], "proba": [ … ], "info": [ … ]
      },
      "sportSlots": [                  // activités hors programme (max 8/jour)
        { "id": "sport-1", "activityType": "sport" | "bike", "label": "Sport", "start": "18:00", "end": "19:30" }
      ]
    }
  ]
}
```

  Les créneaux effectivement affichés un jour = `slotsByDomain[domainId]` (repli : `slots`).
  `sportSlots` conserve son nom historique ; `activityType: "bike"` = Vélo.

### 5.5 Semaines datées (`overrides`)

Clé = date du lundi `YYYY-MM-DD`. Valeur = une semaine complète (même forme que 5.4) +
`weekKey: "A" | "B"`. Résolution de la semaine affichée pour un lundi donné :

1. s'il existe un override pour ce lundi → il s'applique ;
2. sinon, si ce lundi est dans le passé ou la semaine courante → semaine type
   (`weekA`/`weekB` selon la parité) ;
3. sinon (futur) → copie de la semaine résolue deux semaines plus tôt (même parité),
   avec le libellé de la semaine type.

Modifier la **semaine courante** dans la PWA modifie la semaine type (`weekA`/`weekB`) ;
modifier une semaine **future** crée/modifie un override pour son lundi. Un client MCP
qui veut « déplacer un cours la semaine prochaine » doit donc écrire un override (copie de
la semaine résolue puis modification), et ne toucher `weekA`/`weekB` que pour changer le
modèle récurrent. Les jours ou créneaux déjà commencés de la semaine courante sont
verrouillés dans l'interface ; un client externe doit respecter la même règle.

### 5.6 `templates` — modèles personnalisés

`{ id: "template-<ms>", name, createdAt, updatedAt, week: <semaine 5.4> }` (30 au plus).
Appliquer un modèle à une semaine copie `week.days` dans la semaine cible (override ou
semaine type) et met `summary = name`.

### 5.7 `settings.weeklyGoals`

`{ chapters: 1..20, minutes: 60..3600 }` — objectifs hebdomadaires (défaut 4 / 600).

## 6. Comportement de la PWA (`sync.js`)

- **Connexion** : Google (`signInWithPopup`, repli `signInWithRedirect`) ou e-mail/mot de
  passe. Bouton discret dans l'en-tête : *Se connecter* → *Synchronisation…* →
  *Synchronisé* / *Hors ligne* / *Erreur sync*.
- **Première connexion d'un compte sur l'appareil** (migration, idempotente) :
  1. copie de sauvegarde `backup-v1` dans `…:pre-sync-backup` (une par uid, jamais
     écrasée) et en tête des sauvegardes automatiques (*Avant synchronisation*) ;
  2. lecture des 6 documents depuis le serveur (réseau requis ; sinon nouvel essai 15 s
     plus tard, l'app reste utilisable) ;
  3. fusion : chaque entrée locale prend son horodatage intrinsèque (`updatedAt`,
     `completedAt`, `createdAt`…) ou 0 s'il n'y en a pas (semaines, objectifs) → les
     données cloud plus récentes gagnent, les entrées absentes d'un côté sont ajoutées ;
     rien n'est supprimé localement ;
  4. envoi des entrées locales gagnantes.
- **Ensuite** : `saveProgress()`/`saveSettings()` appellent `notifySyncChange()` →
  envoi groupé après 1,2 s (et immédiat quand l'app passe en arrière-plan). Le diff est
  calculé contre l'« ombre » `…:sync` (dernier état connu par entrée).
- **Changements distants** : `onSnapshot` sur les 6 documents ; avant d'appliquer, les
  modifications locales non encore envoyées sont capturées (elles gardent leur `t`), puis
  les entrées distantes plus récentes sont écrites dans le localStorage et
  `reloadPersistedState()` rafraîchit l'interface.
- **Hors ligne** : cache Firestore persistant (IndexedDB) ; les écritures sont mises en
  file et partent au retour du réseau.
- **Déconnexion** : arrête l'écoute ; les données locales et l'ombre sont conservées.
  Se connecter avec **un autre compte** fusionne les données locales dans ce compte.

## 7. Limites connues

- Horodatage client : une horloge d'appareil très décalée peut faire gagner une ancienne
  modification sur la même entrée.
- Taille : 1 Mio par document. `activity` (~250 o/séance) et `overrides` (~3–5 Ko/semaine)
  croissent sans élagage ; prévoir un archivage annuel au-delà de ~2 ans d'usage.
- Le service worker n'intercepte ni ne met en cache Firebase/Google/gstatic : au tout premier
  lancement hors ligne, le SDK n'est pas chargé et l'app tourne en local seul.
