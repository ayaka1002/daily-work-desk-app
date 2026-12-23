export const privateLabels = { client: '', pr: '', trial: '' };

export function setPrivateLabels(value: unknown) {
  if (!value || typeof value !== 'object') throw new Error('設定を読み込めません');
  const labels = value as Record<string, unknown>;
  if (['client', 'pr', 'trial'].some(key => typeof labels[key] !== 'string' || !labels[key]))
    throw new Error('設定を読み込めません');
  privateLabels.client = labels.client as string;
  privateLabels.pr = labels.pr as string;
  privateLabels.trial = labels.trial as string;
}
