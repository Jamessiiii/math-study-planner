// Cloudflare Worker: MCP server « Math Planner » (Streamable HTTP, stateless, JSON responses).
// Served only under /mcp/<MCP_SECRET_PATH>; every other path answers 404.
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { z } from "zod";
import { mutate, readSnapshot, type FirestoreEnv } from "./firestore";
import * as tools from "./tools";

export interface Env extends FirestoreEnv {
  MCP_SECRET_PATH: string;
}

const date = z.string().regex(/^\d{4}-\d{2}-\d{2}$/).describe("Date AAAA-MM-JJ (heure de Guadeloupe)");
const time = z.string().regex(/^\d{2}:\d{2}$/).describe("Heure HH:MM");
const domainId = z.enum(["maths", "proba", "info"]).describe("Matière : maths (Maths Sup L1→L3), proba, info");
const sessionRef = {
  sessionId: z.string().optional().describe("Identifiant de séance renvoyé par get_week (ex. 2026-12-07-mon-slot-1)"),
  date: date.optional().describe("Date de la séance (si slotId est donné au lieu de sessionId)"),
  slotId: z.string().optional().describe("Identifiant du créneau dans la journée (avec date)"),
};

function ok(data: unknown) {
  return { content: [{ type: "text" as const, text: JSON.stringify(data, null, 2) }] };
}
function fail(error: unknown) {
  const message = error instanceof Error ? error.message : String(error);
  return { content: [{ type: "text" as const, text: `Erreur : ${message}` }], isError: true };
}

export function buildServer(env: Env) {
  const server = new McpServer({ name: "math-planner", version: "0.1.0" });

  const read = <A>(fn: (s: Awaited<ReturnType<typeof readSnapshot>>, a: A) => unknown) => async (args: A) => {
    try {
      return ok(fn(await readSnapshot(env), args));
    } catch (error) {
      return fail(error);
    }
  };
  const write = <A>(fn: (s: Awaited<ReturnType<typeof readSnapshot>>, a: A) => { changes: unknown[]; result: unknown }) => async (args: A) => {
    try {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      return ok(await mutate(env, (snapshot) => fn(snapshot, args) as any));
    } catch (error) {
      return fail(error);
    }
  };
  const readOnly = { readOnlyHint: true, openWorldHint: false };
  const mutating = { readOnlyHint: false, destructiveHint: false, openWorldHint: false };

  server.registerTool("get_week", {
    title: "Planning d'une semaine",
    description: "Renvoie le planning résolu de la semaine contenant la date donnée (par défaut la semaine en cours) : semaine A ou B, source (semaine type, override ou héritage), et pour chaque jour la matière, les séances (cours avec le chapitre courant, sport, vélo), leurs identifiants sessionId et si elles ont été travaillées.",
    inputSchema: { date: date.optional() },
    annotations: readOnly,
  }, read((s, a: { date?: string }) => tools.getWeek(s, a)));

  server.registerTool("get_today", {
    title: "Aujourd'hui",
    description: "Résumé du jour : date et heure en Guadeloupe, semaine A/B, séances du jour, prochaine séance, chapitre courant de chaque matière et minutes déjà travaillées aujourd'hui.",
    inputSchema: {},
    annotations: readOnly,
  }, read((s) => tools.getToday(s, {})));

  server.registerTool("list_chapters", {
    title: "Chapitres et progression",
    description: "Liste le catalogue des chapitres (139) avec statut (todo, active, done, review), maîtrise 0-4, dates et chapitre courant de chaque matière, plus un résumé fait/total par matière. Filtres optionnels par matière, statut ou bloc courant.",
    inputSchema: {
      domainId: domainId.optional(),
      status: z.enum(["todo", "active", "done", "review"]).optional().describe("Ne garder que ce statut"),
      onlyCurrentBlock: z.boolean().optional().describe("Seulement les blocs en cours"),
    },
    annotations: readOnly,
  }, read((s, a: { domainId?: string; status?: string; onlyCurrentBlock?: boolean }) => tools.listChapters(s, a)));

  server.registerTool("get_stats", {
    title: "Statistiques",
    description: "Statistiques : semaine en cours (chapitres finis et minutes travaillées vs objectifs), période glissante (minutes, jours actifs, chapitres finis, répartition par matière), série de jours actifs, avancement par matière et chapitres à revoir.",
    inputSchema: { days: z.number().int().min(1).max(365).optional().describe("Taille de la période glissante en jours (défaut 30)") },
    annotations: readOnly,
  }, read((s, a: { days?: number }) => tools.getStats(s, a)));

  server.registerTool("set_chapter_progress", {
    title: "Mettre à jour un chapitre",
    description: "Change le statut (todo, active, done, review), la maîtrise (0 Non évalué, 1 Lu, 2 Compris, 3 Exercices, 4 Maîtrise), note une révision ou modifie les notes d'un chapitre. Marquer « done » fixe la date de validation ; l'action est ajoutée au fil d'activité. Renvoie l'avant/après.",
    inputSchema: {
      chapterId: z.string().describe("Identifiant du chapitre (ex. l1-01, info-15) — voir list_chapters"),
      status: z.enum(["todo", "active", "done", "review"]).optional(),
      mastery: z.number().int().min(0).max(4).optional(),
      reviewed: z.boolean().optional().describe("true pour noter une révision maintenant"),
      notes: z.string().max(5000).nullable().optional().describe("Notes libres (chaîne vide ou null pour effacer)"),
    },
    annotations: mutating,
  }, write((s, a: Parameters<typeof tools.setChapterProgress>[1]) => tools.setChapterProgress(s, a)));

  server.registerTool("add_session", {
    title: "Ajouter une séance",
    description: "Ajoute une séance à une date précise (uniquement cette semaine-là : la semaine devient personnalisée via un override, la semaine type n'est pas modifiée). kind = cours (par défaut, matière du jour sauf domainId), sport ou velo. Refusé dans le passé, en cas de chevauchement ou au-delà de 4 cours / 8 activités par jour.",
    inputSchema: {
      date,
      start: time,
      end: time,
      kind: z.enum(["cours", "sport", "velo"]).optional(),
      domainId: domainId.optional(),
      label: z.string().max(60).optional(),
    },
    annotations: mutating,
  }, write((s, a: Parameters<typeof tools.addSession>[1]) => tools.addSession(s, a)));

  server.registerTool("move_session", {
    title: "Déplacer une séance",
    description: "Déplace une séance (cours, sport ou vélo) vers une autre date et/ou un autre horaire, en gardant sa durée si seule l'heure de début change. Ne touche que les semaines concernées (overrides). Refusé si la séance ou le nouvel horaire est déjà passé, ou en cas de conflit.",
    inputSchema: { ...sessionRef, newDate: date.optional(), newStart: time.optional(), newEnd: time.optional() },
    annotations: mutating,
  }, write((s, a: Parameters<typeof tools.moveSession>[1]) => tools.moveSession(s, a)));

  server.registerTool("remove_session", {
    title: "Supprimer une séance",
    description: "Supprime une séance d'une date précise (uniquement cette semaine-là, via un override). Refusé pour une séance passée ou déjà commencée.",
    inputSchema: sessionRef,
    annotations: { ...mutating, destructiveHint: true },
  }, write((s, a: Parameters<typeof tools.removeSession>[1]) => tools.removeSession(s, a)));

  server.registerTool("set_week_template", {
    title: "Modifier la semaine type A ou B",
    description: "Modifie le modèle récurrent de la semaine A ou B (jours actifs, matière du jour, cours et activités). Seuls les jours listés changent ; une liste courses ou activities remplace celle du jour. S'applique aux semaines qui n'ont pas d'override.",
    inputSchema: {
      weekKey: z.enum(["A", "B"]),
      summary: z.string().max(120).optional(),
      days: z.array(z.object({
        dayId: z.enum(["mon", "tue", "wed", "thu", "fri", "sat", "sun"]),
        enabled: z.boolean().optional(),
        domainId: domainId.optional(),
        courses: z.array(z.object({ start: time, end: time, label: z.string().max(60).optional(), domainId: domainId.optional() })).max(4).optional(),
        activities: z.array(z.object({ start: time, end: time, kind: z.enum(["sport", "velo"]).optional(), label: z.string().max(60).optional() })).max(8).optional(),
      })).max(7),
    },
    annotations: mutating,
  }, write((s, a: Parameters<typeof tools.setWeekTemplate>[1]) => tools.setWeekTemplate(s, a)));

  server.registerTool("set_weekly_goals", {
    title: "Objectifs hebdomadaires",
    description: "Fixe les objectifs de la semaine : nombre de chapitres (1-20) et minutes de travail (60-3600).",
    inputSchema: { chapters: z.number().int().min(1).max(20).optional(), minutes: z.number().int().min(60).max(3600).optional() },
    annotations: mutating,
  }, write((s, a: { chapters?: number; minutes?: number }) => tools.setWeeklyGoals(s, a)));

  server.registerTool("log_activity", {
    title: "Noter une séance travaillée",
    description: "Marque une séance du planning comme travaillée (sessionId de get_week ; durée du créneau par défaut, chapitre courant de la matière) ou ajoute une séance libre (date + domainId + minutes). remove=true retire la séance travaillée. Alimente les statistiques et la régularité.",
    inputSchema: {
      ...sessionRef,
      minutes: z.number().int().min(1).max(1440).optional(),
      chapterId: z.string().optional().describe("Chapitre travaillé (défaut : chapitre courant)"),
      domainId: domainId.optional().describe("Obligatoire pour une séance libre"),
      remove: z.boolean().optional(),
    },
    annotations: mutating,
  }, write((s, a: Parameters<typeof tools.logActivity>[1]) => tools.logActivity(s, a)));

  return server;
}

function safeEqual(a: string, b: string) {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i += 1) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

export function isMcpPath(pathname: string, secret: string | undefined) {
  if (!secret || secret.length < 32) return false;
  const match = /^\/mcp\/([^/]+)\/?$/.exec(pathname);
  return Boolean(match && safeEqual(match[1], secret));
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    if (!isMcpPath(url.pathname, env.MCP_SECRET_PATH)) return new Response("Not found", { status: 404 });
    const transport = new WebStandardStreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    const server = buildServer(env);
    await server.connect(transport);
    try {
      return await transport.handleRequest(request);
    } finally {
      // Stateless: one server per request.
      server.close().catch(() => {});
    }
  },
};
