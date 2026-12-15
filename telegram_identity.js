const {createHmac,timingSafeEqual}=require('node:crypto');

module.exports = function telegramIdentity(raw, token) {
  if (!token || typeof raw !== 'string' || raw.length > 16384) return null;
  const params = new URLSearchParams(raw);
  const hash = params.get('hash');
  if (!/^[a-f0-9]{64}$/.test(hash) || new Set(params.keys()).size !== params.size) return null;
  params.delete('hash');
  params.sort();
  const text = Array.from(params, ([k,v]) => k+'='+v).join('\n');
  const key = createHmac('sha256','WebAppData').update(token).digest();
  const digest = createHmac('sha256', key).update(text).digest();
  if (!timingSafeEqual(digest, Buffer.from(hash,'hex'))) return null;
  const age = Math.floor(Date.now()/1000) - Number(params.get('auth_date'));
  if (!Number.isInteger(age) || age < -30 || age > 600) return null;
  try {
    const id = JSON.parse(params.get('user')).id;
    return Number.isSafeInteger(id) && id > 0 ? id : null;
  } catch { return null; }
};
