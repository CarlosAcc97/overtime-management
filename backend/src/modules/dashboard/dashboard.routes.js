import { Router } from 'express';
import { db } from '../../config/database.js';
import { overtimeRecords, users, costCenters, departments } from '../../db/schema.js';
import { eq, and, gte, lte, notInArray, desc, sql, inArray } from 'drizzle-orm';
import { ok } from '../../utils/response.js';
import { authenticate } from '../../middleware/authenticate.js';
import { anyRole, onlyJefaturaOrAdmin } from '../../middleware/authorize.js';
import { STATUS, ROLES } from '../../config/constants.js';

const router = Router();
router.use(authenticate);

// ─── Helpers de período de facturación (ciclo 21 → 20) ───────────────────────

/**
 * Inicio del período de facturación actual.
 * Si hoy >= 21 → el 21 de este mes; si hoy < 21 → el 21 del mes anterior.
 */
function currentBillingStart() {
  const today = new Date();
  const day   = today.getDate();
  if (day >= 21) return new Date(today.getFullYear(), today.getMonth(), 21);
  return new Date(today.getFullYear(), today.getMonth() - 1, 21);
}

/**
 * Retorna { start, end } en formato YYYY-MM-DD para el período dado.
 * start/end = null → sin filtro de fecha (histórico).
 */
function billingDates(period = 'mes') {
  const today    = new Date();
  const todayStr = today.toISOString().slice(0, 10);
  const curStart = currentBillingStart();

  if (period === 'mes') {
    return { start: curStart.toISOString().slice(0, 10), end: todayStr };
  }
  if (period === 'anio') {
    const y = today.getFullYear();
    const m = today.getMonth();
    const start = (m === 0 && today.getDate() <= 20)
      ? `${y - 1}-12-21`
      : `${y}-01-21`;
    return { start, end: todayStr };
  }
  return { start: null, end: null }; // historico
}

/**
 * Genera la lista de períodos 21-20 para el gráfico de tendencia.
 */
function billingPeriodsList(period = 'mes') {
  const today    = new Date();
  const curStart = currentBillingStart();
  const addM     = (d, n) => new Date(d.getFullYear(), d.getMonth() + n, d.getDate());

  const buildPeriod = (startDate, isLast) => {
    // El período va del 21 de startDate al 20 del mes siguiente; se etiqueta
    // con el mes de término (el mes siguiente al de inicio).
    const labelDate = new Date(startDate.getFullYear(), startDate.getMonth() + 1, 1);
    return {
      label: labelDate.toLocaleDateString('es-CL', { month: 'short', year: '2-digit' }),
      start: startDate.toISOString().slice(0, 10),
      end:   (isLast ? today : new Date(startDate.getFullYear(), startDate.getMonth() + 1, 20)).toISOString().slice(0, 10),
    };
  };

  if (period === 'mes') {
    return Array.from({ length: 6 }, (_, i) => buildPeriod(addM(curStart, -(5 - i)), i === 5));
  }
  if (period === 'anio') {
    const y = today.getFullYear();
    const m = today.getMonth();
    const yearStart = (m === 0 && today.getDate() <= 20)
      ? new Date(y - 1, 11, 21)
      : new Date(y, 0, 21);
    const periods = [];
    let d = new Date(yearStart);
    while (d <= curStart) {
      periods.push(buildPeriod(new Date(d), d.getTime() === curStart.getTime()));
      d = new Date(d.getFullYear(), d.getMonth() + 1, 21);
    }
    return periods;
  }
  // historico: últimos 24 períodos
  return Array.from({ length: 24 }, (_, i) => buildPeriod(addM(curStart, -(23 - i)), i === 23));
}

/** Scope de registros visible para el usuario según su rol */
async function getUserScope(userId, role) {
  if (role === ROLES.FUNCIONARIO) return [eq(overtimeRecords.userId, userId)];
  if (role === ROLES.JEFATURA) {
    const team = await db.select({ id: users.id }).from(users).where(eq(users.supervisorId, userId));
    return [inArray(overtimeRecords.userId, [userId, ...team.map(u => u.id)])];
  }
  return []; // admin: sin filtro de usuario
}

// ─── KPIs globales ────────────────────────────────────────────────────────────
router.get('/kpis', anyRole, async (req, res) => {
  const { id: userId, role } = req.user;
  const period = req.query.period || 'mes';

  const { start, end } = billingDates(period);
  const curStart = currentBillingStart();
  const prevStart = new Date(curStart.getFullYear(), curStart.getMonth() - 1, 21);
  const prevEnd   = new Date(curStart.getFullYear(), curStart.getMonth(), 20);

  const scopeArr = await getUserScope(userId, role);
  const exclude  = notInArray(overtimeRecords.status, [STATUS.RECHAZADO, STATUS.ANULADO]);

  const addScope = (...extra) => {
    const all = [...scopeArr, ...extra];
    return all.length ? and(...all) : undefined;
  };

  // Horas del período seleccionado
  const periodConds = start
    ? [gte(overtimeRecords.date, start), lte(overtimeRecords.date, end), exclude]
    : [exclude];
  const [totalPeriod] = await db
    .select({ h: sql`COALESCE(SUM(hours_calculated),0)`, c: sql`count(*)` })
    .from(overtimeRecords).where(addScope(...periodConds));

  // Tendencia vs período anterior (solo para 'mes')
  let trend = null;
  if (period === 'mes') {
    const [totalPrev] = await db
      .select({ h: sql`COALESCE(SUM(hours_calculated),0)` })
      .from(overtimeRecords)
      .where(addScope(
        gte(overtimeRecords.date, prevStart.toISOString().slice(0, 10)),
        lte(overtimeRecords.date, prevEnd.toISOString().slice(0, 10)),
        exclude,
      ));
    const prevH = parseFloat(totalPrev?.h ?? 0);
    const curH  = parseFloat(totalPeriod?.h ?? 0);
    trend = prevH > 0 ? ((curH - prevH) / prevH * 100).toFixed(1) : null;
  }

  // Pendientes (estado actual, sin filtro de fecha)
  const [pending] = await db
    .select({ count: sql`count(*)` })
    .from(overtimeRecords)
    .where(addScope(eq(overtimeRecords.status, STATUS.PENDIENTE)));

  // Aprobados en el período
  const approvedConds = start
    ? [eq(overtimeRecords.status, STATUS.APROBADO), gte(overtimeRecords.date, start), lte(overtimeRecords.date, end)]
    : [eq(overtimeRecords.status, STATUS.APROBADO)];
  const [approved] = await db
    .select({ count: sql`count(*)` })
    .from(overtimeRecords).where(addScope(...approvedConds));

  // Retenidos (estado actual, sin filtro de fecha)
  const [retained] = await db
    .select({ count: sql`count(*)` })
    .from(overtimeRecords)
    .where(addScope(eq(overtimeRecords.status, STATUS.RETENIDO)));

  // Con alertas en el período
  const alertConds = start
    ? [gte(overtimeRecords.date, start), lte(overtimeRecords.date, end), sql`alert_level > 0`]
    : [sql`alert_level > 0`];
  const [withAlerts] = await db
    .select({ count: sql`count(*)` })
    .from(overtimeRecords).where(addScope(...alertConds));

  // Distribución de horas por estado en el período
  const dateRangeConds = start ? [gte(overtimeRecords.date, start), lte(overtimeRecords.date, end)] : [];
  const excludeAnulado = notInArray(overtimeRecords.status, [STATUS.ANULADO]);

  const [approvedH] = await db
    .select({ h: sql`COALESCE(SUM(hours_calculated),0)` })
    .from(overtimeRecords)
    .where(addScope(eq(overtimeRecords.status, STATUS.APROBADO), excludeAnulado, ...dateRangeConds));

  const [pendingH] = await db
    .select({ h: sql`COALESCE(SUM(hours_calculated),0)` })
    .from(overtimeRecords)
    .where(addScope(
      inArray(overtimeRecords.status, [STATUS.PENDIENTE, STATUS.ACLARACION_SOLICITADA, STATUS.RETENIDO]),
      excludeAnulado, ...dateRangeConds,
    ));

  const [rejectedH] = await db
    .select({ h: sql`COALESCE(SUM(hours_calculated),0)` })
    .from(overtimeRecords)
    .where(addScope(eq(overtimeRecords.status, STATUS.RECHAZADO), ...dateRangeConds));

  // ── Tarifas por funcionario (mapa en memoria para calcular costos) ──────────
  const rateRows = await db.select({ id: users.id, hourlyRate: users.hourlyRate }).from(users);
  const rateMap  = Object.fromEntries(rateRows.map(u => [u.id, u.hourlyRate ?? 5000]));

  // ── Costo del período SELECCIONADO (horas ponderadas × tarifa) ──────────────
  const costConds = start
    ? [gte(overtimeRecords.date, start), lte(overtimeRecords.date, end), exclude]
    : [exclude];
  const costRows = await db
    .select({ userId: overtimeRecords.userId, weighted: sql`COALESCE(SUM(hours_calculated * factor),0)` })
    .from(overtimeRecords).where(addScope(...costConds))
    .groupBy(overtimeRecords.userId);
  let periodCost = 0;
  for (const r of costRows) periodCost += parseFloat(r.weighted) * (rateMap[r.userId] ?? 5000);

  // ── Fechas base ─────────────────────────────────────────────────────────────
  const now         = new Date();
  const curStartStr = curStart.toISOString().slice(0, 10);
  const MS_DAY      = 86400000;

  // Período de facturación en curso (encabezado): se rotula por su mes de término
  const curPeriodEnd = new Date(curStart.getFullYear(), curStart.getMonth() + 1, 20);
  const labelDate    = new Date(curStart.getFullYear(), curStart.getMonth() + 1, 1);
  const currentPeriodLabel = labelDate.toLocaleDateString('es-CL', { month: 'long', year: 'numeric' });

  // ── Proyección proporcional según el período SELECCIONADO ───────────────────
  //   mes  → al cierre del período en curso (20 del mes siguiente)
  //   anio → al cierre del año fiscal (20 de diciembre)
  //   histórico → sin proyección (se muestra el total acumulado)
  let projStart = null, projFullEnd = null;
  if (period === 'mes') {
    projStart   = curStart;
    projFullEnd = curPeriodEnd;
  } else if (period === 'anio' && start) {
    projStart   = new Date(start + 'T00:00:00');
    projFullEnd = new Date(projStart.getFullYear(), 11, 20);                  // 20-dic
    if (projFullEnd <= projStart) projFullEnd = new Date(projStart.getFullYear() + 1, 11, 20);
  }

  const elapsedHours   = parseFloat(totalPeriod?.h ?? 0);
  let projectedHours   = elapsedHours;
  let projectedCostCLP = periodCost;
  let projectionEnd    = null;
  if (projStart) {
    const daysElapsed = Math.max(1, Math.floor((now - projStart) / MS_DAY) + 1);
    const totalDays   = Math.floor((projFullEnd - projStart) / MS_DAY) + 1;
    const factorProj  = daysElapsed >= totalDays ? 1 : totalDays / daysElapsed;
    projectedHours    = elapsedHours * factorProj;
    projectedCostCLP  = periodCost * factorProj;
    projectionEnd     = projFullEnd.toISOString().slice(0, 10);
  }

  ok(res, {
    monthHours:    parseFloat(totalPeriod?.h ?? 0),
    monthRecords:  Number(totalPeriod?.c ?? 0),
    trend,
    approvedHours:  parseFloat(approvedH?.h  ?? 0),
    pendingHours:   parseFloat(pendingH?.h   ?? 0),
    rejectedHours:  parseFloat(rejectedH?.h  ?? 0),
    periodCostCLP:      Math.round(periodCost),
    projectedHours:     parseFloat(projectedHours.toFixed(1)),
    projectedCostCLP:   Math.round(projectedCostCLP),
    projectionEnd,
    currentPeriodLabel,
    currentPeriodStart: curStartStr,
    currentPeriodEnd:   curPeriodEnd.toISOString().slice(0, 10),
    pendingCount:  Number(pending?.count ?? 0),
    approvedMonth: Number(approved?.count ?? 0),
    retainedCount: Number(retained?.count ?? 0),
    alertsCount:   Number(withAlerts?.count ?? 0),
    period,
    periodStart: start,
    periodEnd:   end,
  });
});

// ─── Tendencia por períodos de facturación ────────────────────────────────────
router.get('/monthly-trend', onlyJefaturaOrAdmin, async (req, res) => {
  const { id: userId, role } = req.user;
  const period     = req.query.period || 'mes';
  const teamFilter = await getUserScope(userId, role);
  const periods    = billingPeriodsList(period);
  // Se excluyen solo las ANULADAS. Las RECHAZADAS se separan en su propia serie
  // (`rechazadas`) para poder revisar el volumen completo sin inflar el total válido.
  const exclude    = notInArray(overtimeRecords.status, [STATUS.ANULADO]);

  // Consultas secuenciales — libsql/Turso no soporta concurrencia
  const data = [];
  for (const p of periods) {
    const base  = and(gte(overtimeRecords.date, p.start), lte(overtimeRecords.date, p.end), exclude);
    const where = teamFilter.length ? and(...teamFilter, base) : base;
    const [row] = await db.select({
      hours:       sql`COALESCE(SUM(CASE WHEN status <> 'RECHAZADO' THEN hours_calculated ELSE 0 END),0)`,
      rejected:    sql`COALESCE(SUM(CASE WHEN status =  'RECHAZADO' THEN hours_calculated ELSE 0 END),0)`,
      count:       sql`SUM(CASE WHEN status <> 'RECHAZADO' THEN 1 ELSE 0 END)`,
      approved:    sql`SUM(CASE WHEN status =  'APROBADO'  THEN 1 ELSE 0 END)`,
    }).from(overtimeRecords).where(where);
    data.push({
      month:      p.label,
      horas:      parseFloat(row?.hours ?? 0),
      rechazadas: parseFloat(row?.rejected ?? 0),
      registros:  Number(row?.count ?? 0),
      aprobados:  Number(row?.approved ?? 0),
    });
  }

  ok(res, { trend: data });
});

// ─── Tendencia multi-serie por grupo (centro de costo o departamento) ──────────
router.get('/trend-by', onlyJefaturaOrAdmin, async (req, res) => {
  const { id: userId, role } = req.user;
  const period     = req.query.period || 'mes';
  const groupBy    = req.query.groupBy === 'department' ? 'department' : 'costCenter';
  const departmentId = req.query.departmentId ? parseInt(req.query.departmentId) : null;
  const teamFilter = await getUserScope(userId, role);
  const periods    = billingPeriodsList(period);
  const exclude    = notInArray(overtimeRecords.status, [STATUS.RECHAZADO, STATUS.ANULADO]);

  // Filtro opcional por departamento (para ver el corte de centros de costo de
  // un solo departamento). Se resuelven sus funcionarios una sola vez.
  let deptUserIds = null;
  if (departmentId) {
    const deptUsers = await db.select({ id: users.id }).from(users).where(eq(users.departmentId, departmentId));
    deptUserIds = deptUsers.map(u => u.id);
    if (deptUserIds.length === 0) return ok(res, { trend: [], groups: [] });
  }

  // Catálogo de etiquetas del grupo elegido
  const labelMap = {};
  if (groupBy === 'department') {
    const rows = await db.select({ id: departments.id, name: departments.name }).from(departments);
    for (const d of rows) labelMap[d.id] = d.name;
  } else {
    const rows = await db.select({ id: costCenters.id, name: costCenters.name }).from(costCenters);
    for (const c of rows) labelMap[c.id] = c.name;
  }

  // Acumular horas por período y grupo — consultas secuenciales (Turso)
  const periodRows  = [];
  const groupTotals = {};
  for (const p of periods) {
    const conds = [gte(overtimeRecords.date, p.start), lte(overtimeRecords.date, p.end), exclude];
    if (deptUserIds) conds.push(inArray(overtimeRecords.userId, deptUserIds));
    const base  = and(...conds);
    const where = teamFilter.length ? and(...teamFilter, base) : base;

    const rows = groupBy === 'department'
      ? await db.select({ g: users.departmentId, hours: sql`COALESCE(SUM(hours_calculated),0)` })
          .from(overtimeRecords)
          .innerJoin(users, eq(overtimeRecords.userId, users.id))
          .where(where).groupBy(users.departmentId)
      : await db.select({ g: overtimeRecords.costCenterId, hours: sql`COALESCE(SUM(hours_calculated),0)` })
          .from(overtimeRecords)
          .where(where).groupBy(overtimeRecords.costCenterId);

    const data = {};
    for (const r of rows) {
      if (r.g == null) continue; // registros sin grupo asignado
      const h = parseFloat(r.hours);
      data[r.g] = h;
      groupTotals[r.g] = (groupTotals[r.g] ?? 0) + h;
    }
    periodRows.push({ month: p.label, data });
  }

  // Grupos con datos, ordenados por total; máximo 8 para mantener legible el gráfico
  const groups = Object.keys(groupTotals)
    .filter(id => groupTotals[id] > 0)
    .sort((a, b) => groupTotals[b] - groupTotals[a])
    .slice(0, 8)
    .map(id => ({ key: `g${id}`, label: labelMap[id] ?? `#${id}` }));

  const trend = periodRows.map(pr => {
    const row = { month: pr.month };
    for (const g of groups) {
      const id = g.key.slice(1);
      row[g.key] = parseFloat((pr.data[id] ?? 0).toFixed(1));
    }
    return row;
  });

  ok(res, { trend, groups });
});

// ─── Horas por centro de costo ────────────────────────────────────────────────
router.get('/by-cost-center', onlyJefaturaOrAdmin, async (req, res) => {
  const { start, end } = billingDates(req.query.period || 'mes');
  const exclude = notInArray(overtimeRecords.status, [STATUS.RECHAZADO, STATUS.ANULADO]);
  const where   = start
    ? and(gte(overtimeRecords.date, start), lte(overtimeRecords.date, end), exclude)
    : exclude;

  const rows   = await db.select({
    costCenterId: overtimeRecords.costCenterId,
    hours: sql`COALESCE(SUM(hours_calculated),0)`,
    count: sql`count(*)`,
  }).from(overtimeRecords).where(where).groupBy(overtimeRecords.costCenterId);

  const ccList = await db.select().from(costCenters);
  const ccMap  = Object.fromEntries(ccList.map(c => [c.id, c]));

  ok(res, {
    byCostCenter: rows.map(r => ({
      name:      ccMap[r.costCenterId]?.name ?? 'Sin asignar',
      code:      ccMap[r.costCenterId]?.code ?? '—',
      horas:     parseFloat(r.hours),
      registros: Number(r.count),
    })).sort((a, b) => b.horas - a.horas),
  });
});

// ─── Top funcionarios por horas ───────────────────────────────────────────────
router.get('/top-employees', onlyJefaturaOrAdmin, async (req, res) => {
  const { id: userId, role } = req.user;
  const { start, end } = billingDates(req.query.period || 'mes');
  const teamFilter = await getUserScope(userId, role);
  const exclude    = notInArray(overtimeRecords.status, [STATUS.RECHAZADO, STATUS.ANULADO]);

  const dateFilter = start
    ? and(gte(overtimeRecords.date, start), lte(overtimeRecords.date, end), exclude)
    : exclude;
  const where = teamFilter.length ? and(...teamFilter, dateFilter) : dateFilter;

  const rows = await db.select({
    userId:  overtimeRecords.userId,
    hours:   sql`COALESCE(SUM(hours_calculated),0)`,
    count:   sql`count(*)`,
    alerts:  sql`SUM(CASE WHEN alert_level > 0 THEN 1 ELSE 0 END)`,
  }).from(overtimeRecords).where(where)
    .groupBy(overtimeRecords.userId)
    .orderBy(desc(sql`SUM(hours_calculated)`))
    .limit(10);

  // Consultas secuenciales — libsql/Turso no soporta concurrencia
  const enriched = [];
  for (const r of rows) {
    const [u] = await db
      .select({ firstName: users.firstName, lastName: users.lastName, employeeId: users.employeeId })
      .from(users).where(eq(users.id, r.userId)).limit(1);
    enriched.push({
      name:       u ? `${u.firstName} ${u.lastName}` : `ID ${r.userId}`,
      employeeId: u?.employeeId,
      horas:      parseFloat(r.hours),
      registros:  Number(r.count),
      alertas:    Number(r.alerts),
    });
  }

  ok(res, { topEmployees: enriched });
});

// ─── Distribución por tipo de hora extra ─────────────────────────────────────
router.get('/by-type', onlyJefaturaOrAdmin, async (req, res) => {
  const { start, end } = billingDates(req.query.period || 'mes');
  const exclude = notInArray(overtimeRecords.status, [STATUS.RECHAZADO, STATUS.ANULADO]);
  const where   = start
    ? and(gte(overtimeRecords.date, start), lte(overtimeRecords.date, end), exclude)
    : exclude;

  const rows = await db.select({
    overtimeType: overtimeRecords.overtimeType,
    hours:        sql`COALESCE(SUM(hours_calculated),0)`,
    count:        sql`count(*)`,
  }).from(overtimeRecords).where(where).groupBy(overtimeRecords.overtimeType);

  const labels = { extra: 'Horas extras', super_extra: 'Super extras', especial: 'Especiales' };
  ok(res, {
    byType: rows.map(r => ({
      name:      labels[r.overtimeType] || r.overtimeType,
      horas:     parseFloat(r.hours),
      registros: Number(r.count),
    })),
  });
});

// ─── Análisis de un mes específico (período de facturación 21→20) ─────────────
router.get('/month-analysis', onlyJefaturaOrAdmin, async (req, res) => {
  const { id: userId, role } = req.user;
  const month = req.query.month; // 'YYYY-MM' = mes de término del período
  if (!month || !/^\d{4}-\d{2}$/.test(month)) {
    return res.status(400).json({ success: false, message: 'Parámetro month inválido (use YYYY-MM)' });
  }

  const [y, m] = month.split('-').map(Number);
  const fmt = (d) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  const startDate = new Date(y, m - 2, 21); // 21 del mes anterior
  const endDate   = new Date(y, m - 1, 20); // 20 del mes seleccionado
  const start = fmt(startDate), end = fmt(endDate);

  const scopeArr = await getUserScope(userId, role);
  const exclude  = notInArray(overtimeRecords.status, [STATUS.RECHAZADO, STATUS.ANULADO]);
  const where    = and(gte(overtimeRecords.date, start), lte(overtimeRecords.date, end), exclude, ...scopeArr);

  // Tarifas por funcionario
  const rateRows = await db.select({ id: users.id, hourlyRate: users.hourlyRate }).from(users);
  const rateMap  = Object.fromEntries(rateRows.map(u => [u.id, u.hourlyRate ?? 5000]));

  // Totales
  const [tot] = await db.select({ h: sql`COALESCE(SUM(hours_calculated),0)`, c: sql`count(*)` })
    .from(overtimeRecords).where(where);

  // Costo (horas ponderadas × tarifa)
  const costRows = await db.select({ userId: overtimeRecords.userId, weighted: sql`COALESCE(SUM(hours_calculated*factor),0)` })
    .from(overtimeRecords).where(where).groupBy(overtimeRecords.userId);
  let totalCost = 0;
  for (const r of costRows) totalCost += parseFloat(r.weighted) * (rateMap[r.userId] ?? 5000);

  // Horas por día (rellena todos los días del rango con 0)
  const dayRows = await db.select({ date: overtimeRecords.date, hours: sql`COALESCE(SUM(hours_calculated),0)` })
    .from(overtimeRecords).where(where).groupBy(overtimeRecords.date);
  const dayMap = Object.fromEntries(dayRows.map(r => [r.date, parseFloat(r.hours)]));
  const byDay = [];
  let activeDays = 0;
  for (let d = new Date(startDate); d <= endDate; d.setDate(d.getDate() + 1)) {
    const ds = fmt(d);
    const h  = dayMap[ds] ?? 0;
    if (h > 0) activeDays++;
    byDay.push({ date: ds, label: String(d.getDate()), hours: parseFloat(h.toFixed(1)) });
  }

  // Catálogo de departamentos
  const deptAll = await db.select({ id: departments.id, code: departments.code, name: departments.name }).from(departments);
  const deptMap = Object.fromEntries(deptAll.map(d => [d.id, d]));

  // Top funcionarios
  const empRows = await db.select({ userId: overtimeRecords.userId, hours: sql`COALESCE(SUM(hours_calculated),0)` })
    .from(overtimeRecords).where(where)
    .groupBy(overtimeRecords.userId).orderBy(desc(sql`SUM(hours_calculated)`)).limit(10);
  const topEmployees = [];
  for (const r of empRows) {
    const [u] = await db.select({ firstName: users.firstName, lastName: users.lastName, employeeId: users.employeeId, departmentId: users.departmentId })
      .from(users).where(eq(users.id, r.userId)).limit(1);
    topEmployees.push({
      name:       u ? `${u.firstName} ${u.lastName}` : `ID ${r.userId}`,
      employeeId: u?.employeeId ?? null,
      department: u?.departmentId ? (deptMap[u.departmentId]?.name ?? null) : null,
      horas:      parseFloat(parseFloat(r.hours).toFixed(1)),
    });
  }

  // Horas por departamento (quién lideró)
  const deptRows = await db.select({ g: users.departmentId, hours: sql`COALESCE(SUM(hours_calculated),0)` })
    .from(overtimeRecords).innerJoin(users, eq(overtimeRecords.userId, users.id))
    .where(where).groupBy(users.departmentId);
  const byDepartment = deptRows
    .filter(r => r.g != null && parseFloat(r.hours) > 0)
    .map(r => ({ name: deptMap[r.g]?.name ?? `#${r.g}`, code: deptMap[r.g]?.code ?? '—', horas: parseFloat(parseFloat(r.hours).toFixed(1)) }))
    .sort((a, b) => b.horas - a.horas);

  // Horas por centro de costo (administrativo / terreno / …)
  const ccAll = await db.select({ id: costCenters.id, name: costCenters.name }).from(costCenters);
  const ccMap = Object.fromEntries(ccAll.map(c => [c.id, c.name]));
  const ccRows = await db.select({ g: overtimeRecords.costCenterId, hours: sql`COALESCE(SUM(hours_calculated),0)` })
    .from(overtimeRecords).where(where).groupBy(overtimeRecords.costCenterId);
  const byCostCenter = ccRows
    .filter(r => r.g != null && parseFloat(r.hours) > 0)
    .map(r => ({ name: ccMap[r.g] ?? 'Sin asignar', horas: parseFloat(parseFloat(r.hours).toFixed(1)) }))
    .sort((a, b) => b.horas - a.horas);

  ok(res, {
    month,
    label: endDate.toLocaleDateString('es-CL', { month: 'long', year: 'numeric' }),
    start, end,
    summary: {
      totalHours:      parseFloat(parseFloat(tot?.h ?? 0).toFixed(1)),
      totalCostCLP:    Math.round(totalCost),
      records:         Number(tot?.c ?? 0),
      activeDays,
      avgPerActiveDay: activeDays ? parseFloat((parseFloat(tot?.h ?? 0) / activeDays).toFixed(1)) : 0,
    },
    byDay,
    topEmployees,
    byDepartment,
    byCostCenter,
  });
});

// ─── Proyección de costo ──────────────────────────────────────────────────────
router.get('/cost-projection', onlyJefaturaOrAdmin, async (req, res) => {
  const period = req.query.period || 'mes';
  const { start, end } = billingDates(period);
  const exclude = notInArray(overtimeRecords.status, [STATUS.RECHAZADO, STATUS.ANULADO]);
  const where   = start
    ? and(gte(overtimeRecords.date, start), lte(overtimeRecords.date, end), exclude)
    : exclude;

  const rows = await db.select({
    userId:        overtimeRecords.userId,
    weightedHours: sql`COALESCE(SUM(hours_calculated * factor),0)`,
  }).from(overtimeRecords).where(where).groupBy(overtimeRecords.userId);

  let totalCost = 0;
  for (const r of rows) {
    const [u] = await db
      .select({ hourlyRate: users.hourlyRate })
      .from(users).where(eq(users.id, r.userId)).limit(1);
    totalCost += parseFloat(r.weightedHours) * (u?.hourlyRate ?? 5000);
  }

  const periodLabel = period === 'mes'
    ? 'Período actual'
    : period === 'anio'
      ? `Año ${new Date().getFullYear()}`
      : 'Histórico';

  ok(res, { totalCostCLP: Math.round(totalCost), month: periodLabel });
});

export default router;
