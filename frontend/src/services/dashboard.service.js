import api from './api.js';

export const getKpis = async (period = 'mes') => {
  const { data } = await api.get('/dashboard/kpis', { params: { period } });
  return data.data;
};

export const getMonthlyTrend = async (period = 'mes') => {
  const { data } = await api.get('/dashboard/monthly-trend', { params: { period } });
  return data.data.trend;
};

export const getByCostCenter = async (period = 'mes') => {
  const { data } = await api.get('/dashboard/by-cost-center', { params: { period } });
  return data.data.byCostCenter;
};

export const getTrendBy = async (period = 'mes', groupBy = 'costCenter', departmentId) => {
  const params = { period, groupBy };
  if (departmentId) params.departmentId = departmentId;
  const { data } = await api.get('/dashboard/trend-by', { params });
  return data.data; // { trend, groups }
};

export const getMonthAnalysis = async (month) => {
  const { data } = await api.get('/dashboard/month-analysis', { params: { month } });
  return data.data; // { label, start, end, summary, byDay, topEmployees, byDepartment, byCostCenter }
};

export const getTopEmployees = async (period = 'mes') => {
  const { data } = await api.get('/dashboard/top-employees', { params: { period } });
  return data.data.topEmployees;
};

export const getByType = async (period = 'mes') => {
  const { data } = await api.get('/dashboard/by-type', { params: { period } });
  return data.data.byType;
};

export const getCostProjection = async (period = 'mes') => {
  const { data } = await api.get('/dashboard/cost-projection', { params: { period } });
  return data.data;
};
