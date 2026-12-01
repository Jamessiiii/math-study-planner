# Math Planner MCP (Cloudflare Worker)

Serveur MCP (transport Streamable HTTP, sans état, réponses JSON) qui lit et écrit le
planning de la PWA dans Firestore (`users/{OWNER_UID}/state/*`) en respectant le modèle
de [`docs/SYNC.md`](../docs/SYNC.md) : écriture champ par champ `entries.<clé>`, `t`
strictement croissant, `updatedAt` = heure serveur, `rev` incrémenté, commit atomique
conditionné à l'`updateTime` (nouvel essai automatique si la PWA a écrit entre-temps).

La logique de planning (`src/planner.ts`) est un portage de `app.js`. Un test de parité
exécute le vrai `app.js` et compare la résolution des semaines A/B, des overrides et du
chapitre courant. Le catalogue `src/catalog.json` est généré depuis `data.js`
(`npm run gen:catalog`, à relancer quand le programme change).

## Outils

| Outil | Rôle |
|---|---|
| `get_week` | planning résolu d'une semaine (A/B, source, séances, sessionId, travaillé ou non) |
| `get_today` | jour courant (Guadeloupe), séances, prochaine séance, chapitre courant par matière |
| `list_chapters` | catalogue (139 chapitres) + statut, maîtrise, chapitre courant, résumé par matière |
| `get_stats` | semaine vs objectifs, période glissante, série, répartition, à revoir |
| `set_chapter_progress` | statut / maîtrise / révision / notes d'un chapitre (+ fil d'activité) |
| `add_session` | ajoute un cours, du sport ou du vélo à une date (override de la semaine) |
| `move_session` | déplace une séance (date et/ou heure, durée conservée) |
| `remove_session` | supprime une séance d'une date (override) |
| `set_week_template` | modifie la semaine type A ou B (jours, matière, cours, activités) |
| `set_weekly_goals` | objectifs chapitres / minutes |
| `log_activity` | note (ou retire) une séance travaillée, ou une séance libre |

Chaque écriture renvoie `changed` (liste lisible) et l'avant/après utile. Les écritures
dans le passé ou sur un créneau déjà commencé sont refusées, comme dans l'app.

## Sécurité

- Seule la route `/mcp/<MCP_SECRET_PATH>` répond (secret ≥ 32 caractères, comparaison à
  temps constant) ; tout le reste renvoie 404.
- Le Worker n'agit que sur `OWNER_UID`. En production il s'authentifie avec un compte de
  service (`GCP_SERVICE_ACCOUNT`, JWT RS256 signé par WebCrypto, portée `datastore`).
- Aucun secret dans git : `.dev.vars` est ignoré, les secrets de production passent par
  `wrangler secret put`.

## Développement

```bash
npm install
npm test                  # vitest : parité app.js, outils, encodage, JWT, routage
npm run typecheck
cp .dev.vars.example .dev.vars   # puis renseigner (compte de test en local)
npm run dev               # http://127.0.0.1:8787/mcp/<secret>
```

En local, sans compte de service, le Worker se connecte comme utilisateur de test
(`DEV_AUTH_EMAIL` / `DEV_AUTH_PASSWORD`, uid = `OWNER_UID`) : les règles Firestore
s'appliquent alors exactement comme pour la PWA.

## Déploiement

```bash
npx wrangler login
npx wrangler secret put MCP_SECRET_PATH
npx wrangler secret put OWNER_UID
npx wrangler secret put GCP_SERVICE_ACCOUNT   # JSON du compte de service, sur une ligne
npx wrangler deploy
```

URL du connecteur : `https://math-planner-mcp.<sous-domaine>.workers.dev/mcp/<MCP_SECRET_PATH>`.
