const baseUrl = (process.env.PEN_BRAIN_API_URL || 'http://127.0.0.1:8000').replace(/\/$/, '');

export async function penBrainStatus() {
  try {
    const response = await fetch(`${baseUrl}/health`, { signal: AbortSignal.timeout(2500) });
    if (!response.ok) return { connected: false, endpoint: baseUrl };
    const data = await response.json();
    return { connected: data.status === 'ok' && data.service === 'pen', endpoint: baseUrl };
  } catch {
    return { connected: false, endpoint: baseUrl };
  }
}

export async function saveReplicationMemory(run) {
  const replicated = run.outcomes.reduce((sum, row) => sum + Number(row.replicated || 0), 0);
  const adjustments = run.outcomes.reduce((sum, row) => sum + Number(row.adjustments || 0), 0);
  const lateBills = run.outcomes.reduce((sum, row) => sum + Number(row.lateBills || 0), 0);
  const action = run.action === 'latebills' ? 'late-bill generation' : run.action === 'adjustments' ? 'adjustment generation' : 'monthly replication';
  const content = [
    `QueryViews sales ${action} completed for bill month ${run.billMonth}.`,
    `Rows replicated: ${replicated}. Adjustment records generated: ${adjustments}. Late-bill records generated: ${lateBills}.`,
    `Processed ${run.outcomes.length} office/table combinations across the four configured offices and three BillHistory tables.`,
    `Completed at ${new Date().toISOString()}.`
  ].join('\n');
  try {
    const response = await fetch(`${baseUrl}/api/memories`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        project_id: 'query-views-sales-replication',
        kind: 'episodic',
        content,
        source: 'QueryViews Sales Replication',
        approved: true
      }),
      signal: AbortSignal.timeout(5000)
    });
    if (!response.ok) {
      const error = await response.json().catch(() => ({}));
      return { saved: false, error: error.detail || `PEN Brain returned HTTP ${response.status}.` };
    }
    const memory = await response.json();
    return { saved: true, memoryId: memory.id };
  } catch (error) {
    return { saved: false, error: error.message || 'PEN Brain is unavailable.' };
  }
}
