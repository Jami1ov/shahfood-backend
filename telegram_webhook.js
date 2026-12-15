const { createHmac } = require('node:crypto');

module.exports = function register(app, name, bot, token) {
  if (!bot || !token) return;
  const path = '/telegram/' + name;
  const url = new URL(path, process.env.RENDER_EXTERNAL_URL);
  if (url.protocol !== 'https:') throw Error('HTTPS required');
  const secret = createHmac('sha256', token).update(url.href).digest('hex');
  const seen = new Set();
  app.post(path, (req, res) => {
    if (req.get('X-Telegram-Bot-Api-Secret-Token') !== secret) return res.sendStatus(403);
    const id = req.body?.update_id;
    if (!Number.isSafeInteger(id)) return res.sendStatus(400);
    if (!seen.has(id)) {
      bot.processUpdate(req.body);
      seen.add(id);
      if (seen.size > 2000) seen.delete(seen.values().next().value);
    }
    res.sendStatus(200);
  });
  bot.setWebHook(url.href, {secret_token:secret, allowed_updates:JSON.stringify(['message','callback_query'])})
    .catch(()=>console.error(name + ' webhook setup failed'));
};
