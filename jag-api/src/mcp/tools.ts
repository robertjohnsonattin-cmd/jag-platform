// JAG connector for Claude (MCP) — the four tools.
//
// "Maintenance" here means PREVENTIVE / SCHEDULED property maintenance
// (prop_scheduled_maintenance, routes/properties/scheduled-maintenance.ts) —
// NOT tenant repair tickets (prop_maintenance_tickets) and NOT vehicle (VMS)
// maintenance. Every tool calls the JAG API over HTTP with an exchanged
// jag-mcp token, so the API's own validation and row-level security apply.
// There is deliberately no delete tool.

import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { z } from 'zod';
import { logger } from '../lib/logger';
import { MCP_SCOPE_READ, MCP_SCOPE_WRITE } from './config';
import { McpAuthError, requireScope, type McpCaller } from './auth';

export class JagApiError extends Error {
  constructor(public readonly status: number, public readonly code: string | undefined, message: string) {
    super(message);
  }
}

/** Calls the JAG API as the signed-in user. Path is relative to /api/v1. */
export type JagApiCall = (method: 'GET' | 'POST' | 'PATCH', path: string, body?: unknown) => Promise<unknown>;

const Uuid = z.string().uuid();
const IsoDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Use YYYY-MM-DD');
const Frequency = z.enum(['WEEKLY', 'MONTHLY', 'QUARTERLY', 'BIANNUAL', 'ANNUAL', 'ONE_TIME']);
const Status = z.enum(['ACTIVE', 'PAUSED', 'COMPLETED', 'CANCELLED']);
const Priority = z.enum(['LOW', 'MED', 'HIGH']);
const Responsible = z.enum(['IN_HOUSE', 'CONTRACTOR', 'TENANT', 'OFFICE']);

function result(data: unknown): CallToolResult {
  return {
    content: [{ type: 'text', text: JSON.stringify(data, null, 2) }],
    structuredContent: (data && typeof data === 'object' && !Array.isArray(data) ? data : { items: data }) as Record<string, unknown>,
  };
}

function failure(e: unknown): CallToolResult {
  const message =
    e instanceof McpAuthError ? e.message
      : e instanceof JagApiError ? `JAG API ${e.status}${e.code ? ` ${e.code}` : ''}: ${e.message}`
        : 'Unexpected error calling JAG.';
  return { isError: true, content: [{ type: 'text', text: message }] };
}

interface MaintRow {
  id: string; property_id: string; property_name?: string; unit_id?: string | null; unit_number?: string | null;
  title: string; description?: string | null; frequency: string; next_due_date: string; status: string;
  priority?: string | null; responsible?: string | null; category?: string | null; trade?: string | null;
  contractor_name?: string | null; estimated_cost_ttd?: string | number | null; notes?: string | null;
  last_done_date?: string | null;
}

function slimMaint(r: MaintRow) {
  return {
    id: r.id, property_id: r.property_id, property_name: r.property_name ?? null,
    unit_number: r.unit_number ?? null, title: r.title, description: r.description ?? null,
    frequency: r.frequency, next_due_date: String(r.next_due_date).slice(0, 10), status: r.status,
    priority: r.priority ?? null, responsible: r.responsible ?? null, contractor: r.contractor_name ?? null,
    category: r.category ?? null, trade: r.trade ?? null,
    estimated_cost_ttd: r.estimated_cost_ttd ?? null, notes: r.notes ?? null,
    last_done_date: r.last_done_date ? String(r.last_done_date).slice(0, 10) : null,
  };
}

type ToolMeta = {
  title: string;
  description: string;
  annotations: { readOnlyHint?: boolean; destructiveHint?: boolean; idempotentHint?: boolean; openWorldHint?: boolean };
};

// The SDK's registerTool generics make tsc run out of memory with zod 3
// shapes, so this wrapper types the callback from the shape itself and hands
// the SDK an untyped view. The SDK still validates arguments at runtime.
function addTool<S extends z.ZodRawShape>(
  server: McpServer,
  name: string,
  meta: ToolMeta,
  shape: S,
  cb: (args: z.infer<z.ZodObject<S>>) => Promise<CallToolResult>,
): void {
  const register = server.registerTool.bind(server) as unknown as (
    n: string,
    c: ToolMeta & { inputSchema: z.ZodRawShape },
    f: (args: unknown) => Promise<CallToolResult>,
  ) => void;
  register(name, { ...meta, inputSchema: shape }, (args) => cb(args as z.infer<z.ZodObject<S>>));
}

export function buildJagMcpServer(caller: McpCaller, api: JagApiCall): McpServer {
  const server = new McpServer({ name: 'jag-platform', version: '1.0.0' });

  const audit = (tool: string, target: string | undefined, extra: Record<string, unknown> = {}) =>
    logger.info({ entity: 'MCP', action: 'TOOL_WRITE', via: 'claude', tool, target_id: target, user_sub: caller.sub, username: caller.username, ...extra });

  addTool(server, 'list_properties', {
    title: 'List JAG properties',
    description: 'Lists the active JAG properties with their IDs, codes, names, addresses and unit counts. Use the id with the maintenance tools.',
    annotations: { readOnlyHint: true, openWorldHint: false },
  }, {}, async () => {
    try {
      requireScope(caller, MCP_SCOPE_READ);
      const data = (await api('GET', '/properties?limit=500')) as { properties: Array<Record<string, unknown>> };
      const properties = (data.properties ?? []).map(p => ({
        id: p['id'], code: p['property_code'], name: p['name'],
        address: [p['address_line1'], p['city']].filter(Boolean).join(', '),
        type: p['property_type'], total_units: Number(p['total_units'] ?? 0), rented_units: Number(p['rented_units'] ?? 0),
      }));
      return result({ count: properties.length, properties });
    } catch (e) { return failure(e); }
  });

  addTool(server, 'list_maintenance_schedules', {
    title: 'List scheduled maintenance',
    description: 'Lists preventive/scheduled property maintenance tasks (not tenant repair tickets), soonest due first. Optionally filter by property, status, and a due-date range.',
    annotations: { readOnlyHint: true, openWorldHint: false },
  }, {
      property_id: Uuid.optional().describe('Only this property (id from list_properties).'),
      status: Status.optional().describe('Only tasks with this status. Default: all.'),
      due_from: IsoDate.optional().describe('Only tasks next due on or after this date (YYYY-MM-DD).'),
      due_to: IsoDate.optional().describe('Only tasks next due on or before this date (YYYY-MM-DD).'),
    }, async ({ property_id, status, due_from, due_to }) => {
    try {
      requireScope(caller, MCP_SCOPE_READ);
      const q = new URLSearchParams();
      if (property_id) q.set('property_id', property_id);
      if (status) q.set('status', status);
      const qs = q.toString();
      const rows = (await api('GET', `/properties/scheduled-maintenance${qs ? `?${qs}` : ''}`)) as MaintRow[];
      const items = rows.map(slimMaint).filter(r =>
        (!due_from || r.next_due_date >= due_from) && (!due_to || r.next_due_date <= due_to));
      return result({ count: items.length, items });
    } catch (e) { return failure(e); }
  });

  addTool(server, 'add_maintenance_item', {
    title: 'Add a scheduled maintenance task',
    description: 'Creates a preventive/scheduled maintenance task for a property: what to do, when it is next due, how often it repeats, and who does it.',
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  }, {
      property_id: Uuid.describe('Property id from list_properties.'),
      unit_id: Uuid.optional().describe('Specific unit, if the task is for one unit only.'),
      title: z.string().min(1).max(200).describe('Short task name, e.g. "Service the AC units".'),
      next_due_date: IsoDate.describe('First/next due date, YYYY-MM-DD.'),
      frequency: Frequency.describe('How often it repeats. ONE_TIME for a single job.'),
      responsible: Responsible.optional().describe('Who does it.'),
      priority: Priority.optional(),
      category: z.string().max(30).optional(),
      description: z.string().max(5000).optional(),
      notes: z.string().max(5000).optional(),
      estimated_cost_ttd: z.number().positive().optional().describe('Estimated cost in TT$.'),
    }, async (args) => {
    try {
      requireScope(caller, MCP_SCOPE_WRITE);
      const created = (await api('POST', '/properties/scheduled-maintenance', args)) as MaintRow;
      audit('add_maintenance_item', created?.id, { property_id: args.property_id });
      return result({ created: slimMaint(created) });
    } catch (e) { return failure(e); }
  });

  addTool(server, 'update_maintenance_item', {
    title: 'Update or complete a scheduled maintenance task',
    description: 'Changes a scheduled maintenance task (due date, status, notes, frequency, priority, who does it) and/or marks it done. Marking done logs the completion and moves the next due date forward by the frequency.',
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  }, {
      id: Uuid.describe('Task id from list_maintenance_schedules.'),
      mark_done: z.object({
        completed_date: IsoDate.describe('Date the work was done, YYYY-MM-DD.'),
        completed_by: z.string().max(200).optional(),
        actual_cost_ttd: z.number().positive().optional(),
        notes: z.string().max(5000).optional(),
      }).strict().optional().describe('Set to record the task as done.'),
      next_due_date: IsoDate.optional(),
      status: Status.optional().describe('PAUSED to pause, ACTIVE to resume, CANCELLED to stop it.'),
      notes: z.string().max(5000).optional(),
      title: z.string().min(1).max(200).optional(),
      frequency: Frequency.optional(),
      priority: Priority.optional(),
      responsible: Responsible.optional(),
    }, async ({ id, mark_done, ...changes }) => {
    try {
      requireScope(caller, MCP_SCOPE_WRITE);
      const patch = Object.fromEntries(Object.entries(changes).filter(([, v]) => v !== undefined));
      if (!mark_done && Object.keys(patch).length === 0) {
        return { isError: true, content: [{ type: 'text', text: 'Nothing to change: give mark_done or at least one field.' }] };
      }
      const out: Record<string, unknown> = {};
      if (mark_done) {
        out['completion'] = await api('POST', `/properties/scheduled-maintenance/${id}/complete`, mark_done);
        audit('update_maintenance_item', id, { mark_done: true });
      }
      if (Object.keys(patch).length) {
        out['task'] = slimMaint((await api('PATCH', `/properties/scheduled-maintenance/${id}`, patch)) as MaintRow);
        audit('update_maintenance_item', id, { fields: Object.keys(patch) });
      }
      return result(out);
    } catch (e) { return failure(e); }
  });

  return server;
}
