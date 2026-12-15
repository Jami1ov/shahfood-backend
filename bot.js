const TelegramBot = require('node-telegram-bot-api');
const supabase = require('./config/supabase');

const SHAHRISABZ = { lat: 39.0593, lon: 66.8487 };

const haversine = (lat1, lon1, lat2, lon2) => {
  const R = 6371;
  const dLat = (lat2 - lat1) * Math.PI / 180;
  const dLon = (lon2 - lon1) * Math.PI / 180;
  const a = Math.sin(dLat/2)**2 +
    Math.cos(lat1*Math.PI/180)*Math.cos(lat2*Math.PI/180)*Math.sin(dLon/2)**2;
  return +(R*2*Math.atan2(Math.sqrt(a),Math.sqrt(1-a))).toFixed(1);
};

const fmt = n => n.toLocaleString('uz-UZ') + " so'm";

// Telefon raqamini normallashtirish: faqat raqamlar, 998... ko'rinishida
const normPhone = (p) => {
  let d = String(p || '').replace(/\D/g, '');
  if (d.startsWith('998')) return d;
  if (d.length === 9) return '998' + d;
  return d;
};

// Har bir foydalanuvchining sessiya holati
const sessions = {};

const initBot = (app) => {
  if (!process.env.TELEGRAM_BOT_TOKEN) {
    console.log('⚠️  TELEGRAM_BOT_TOKEN yo\'q — bot o\'chirilgan');
    return;
  }

  const bot = new TelegramBot(process.env.TELEGRAM_BOT_TOKEN, { polling: !process.env.RENDER_EXTERNAL_URL });
  const webApp = { url: 'https://jami1ov.github.io/shahfood-frontend/?mini=1' };
  if (process.env.RENDER_EXTERNAL_URL) {
    bot.setChatMenuButton({
      menu_button: JSON.stringify({ type: 'web_app', text: 'Menyu', web_app: webApp })
    }).catch(()=>console.error('Telegram menu setup failed'));
  }
  console.log('🤖 Telegram bot ishga tushdi');

  // Auth route'lari kodni Telegram orqali yuborishi uchun botni app'ga ulaymiz
  if (app && typeof app.set === 'function') app.set('bot', bot);

  const getSession = (chatId) => {
    if (!sessions[chatId]) sessions[chatId] = { step: 'start', cart: {}, restoId: null };
    return sessions[chatId];
  };

  const mainMenu = (chatId, text = 'Assalomu alaykum! Dasturxon — Shahrisabz yetkazib berish xizmati 🍽️') => {
    bot.sendMessage(chatId, text, {
      reply_markup: {
        keyboard: [
          [{ text: '🍽️ Restoranlar' }, { text: '📦 Buyurtmalarim' }],
          [{ text: '📍 Manzilim', request_location: true }, { text: '👤 Profil' }]
        ],
        resize_keyboard: true
      }
    });
  };

  const askGender = (chatId, sess) => {
    sess.step = 'await_gender';
    bot.sendMessage(chatId, 'Oxirgi savol — jinsingizni tanlang 👇', {
      reply_markup: {
        keyboard: [[{ text: '👨 Erkak' }, { text: '👩 Ayol' }]],
        resize_keyboard: true,
        one_time_keyboard: true
      }
    });
  };

  // Restoran kategoriyalarini ko'rsatish
  const showCategories = async (chatId, sess) => {
    const { data: cats } = await supabase
      .from('menu_categories').select('*')
      .eq('restaurant_id', sess.restoId).order('sort_order');

    sess.categories = cats || [];
    sess.step = 'menu';

    if (!cats || !cats.length) {
      bot.sendMessage(chatId, 'Bu restoranda hozircha menyu qo\'shilmagan 🍽️', {
        reply_markup: { keyboard: [[{ text: '🔙 Orqaga' }]], resize_keyboard: true }
      });
      return;
    }

    const keyboard = cats.map(c => ([{ text: `📂 ${c.name}` }]));
    keyboard.push([{ text: '🛒 Savatcha' }, { text: '🔙 Orqaga' }]);

    bot.sendMessage(chatId, 'Kategoriyani tanlang 👇', {
      reply_markup: { keyboard, resize_keyboard: true }
    });
  };

  // Kategoriya ichidagi taomlarni rasm + tugma bilan ko'rsatish
  const showItems = async (chatId, sess, cat) => {
    const { data: items } = await supabase
      .from('menu_items').select('*')
      .eq('category_id', cat.id).eq('is_available', true);

    if (!items || !items.length) {
      bot.sendMessage(chatId, 'Bu kategoriyada hozircha taom yo\'q.');
      return;
    }

    bot.sendMessage(chatId, `<b>📂 ${cat.name}</b>`, { parse_mode: 'HTML' });

    for (const item of items) {
      const caption =
        `<b>${item.name}</b>\n` +
        (item.description ? `${item.description}\n` : '') +
        `💰 ${fmt(item.price)}`;
      const inline = {
        inline_keyboard: [[{ text: '➕ Savatga qo\'shish', callback_data: `add_${item.id}` }]]
      };

      if (item.image_url) {
        await bot.sendPhoto(chatId, item.image_url, { caption, parse_mode: 'HTML', reply_markup: inline })
          .catch(() => bot.sendMessage(chatId, caption, { parse_mode: 'HTML', reply_markup: inline }));
      } else {
        await bot.sendMessage(chatId, caption, { parse_mode: 'HTML', reply_markup: inline });
      }
    }

    bot.sendMessage(chatId, '⬇️ Boshqa kategoriya yoki 🛒 Savatcha', {
      reply_markup: {
        keyboard: [[{ text: '🔙 Menyuga qaytish' }, { text: '🛒 Savatcha' }]],
        resize_keyboard: true
      }
    });
  };

  // Inline tugma bosilganda (taomni savatga qo'shish)
  bot.on('callback_query', async (q) => {
    const chatId = q.message.chat.id;
    const sess = getSession(chatId);
    const data = q.data || '';

    if (data.startsWith('add_')) {
      const itemId = parseInt(data.slice(4), 10);
      const { data: item } = await supabase
        .from('menu_items').select('*').eq('id', itemId).single();

      if (!item) {
        bot.answerCallbackQuery(q.id, { text: 'Taom topilmadi' });
        return;
      }

      sess.cart[item.id] = { ...item, qty: (sess.cart[item.id]?.qty || 0) + 1 };
      const qty = sess.cart[item.id].qty;
      const total = Object.values(sess.cart).reduce((s, i) => s + i.price * i.qty, 0);

      bot.answerCallbackQuery(q.id, {
        text: `✅ ${item.name} (${qty}x) — savatda ${fmt(total)}`
      });
    }
  });

  // /start
  bot.onText(/\/start/, async (msg) => {
    if (msg.chat.type !== 'private') return;
    const chatId = msg.chat.id;
    const sess = getSession(chatId);

    const { data: user } = await supabase.from('users')
      .select('*').eq('telegram_id', chatId).single();

    // Ro'yxatdan o'tgan (haqiqiy raqami bor) — to'g'ridan menyu
    if (user && user.phone && !String(user.phone).startsWith('tg_')) {
      sess.userId = user.id;
      sess.userName = user.name;
      mainMenu(chatId, `Assalomu alaykum, ${user.name || ''}! 🍽️\nDasturxon — Shahrisabz yetkazib berish xizmati`);
      await bot.sendMessage(chatId, 'Bugun nima yeymiz?', {
        reply_markup: {inline_keyboard: [[{text:'Menyuni ochish', web_app:webApp}]]}
      }).catch(()=>console.error('Mini App launch button failed'));
      return;
    }

    // Ro'yxatdan o'tmagan — telefon raqam so'raymiz
    sess.step = 'await_contact';
    bot.sendMessage(chatId,
      'Assalomu alaykum! 🍽️\nDasturxon — Shahrisabz yetkazib berish xizmatiga xush kelibsiz.\n\nBoshlash uchun telefon raqamingizni ulashing 👇',
      {
        reply_markup: {
          keyboard: [[{ text: '📱 Raqamni ulashish', request_contact: true }]],
          resize_keyboard: true,
          one_time_keyboard: true
        }
      }
    );
  });

  // Restoranlar ro'yxati
  bot.on('message', async (msg) => {
    if (msg.chat.type !== 'private') return;
    const chatId = msg.chat.id;
    const text = msg.text;
    const sess = getSession(chatId);

    // Kontakt ulashilganda — ro'yxatdan o'tkazish
    if (msg.contact) {
      if (msg.contact.user_id !== msg.from.id) return bot.sendMessage(chatId, 'Faqat o‘z raqamingizni ulashing.');
      const phone = normPhone(msg.contact.phone_number);
      const name = msg.from.first_name || 'Telegram foydalanuvchi';
      let user;

      const { data: byPhone } = await supabase.from('users').select('*').eq('phone', phone).single();
      if (byPhone) {
        if (byPhone.telegram_id && String(byPhone.telegram_id) !== String(chatId))
          return bot.sendMessage(chatId, 'Raqam boshqa hisobga bog‘langan.');
        await supabase.from('users').update({ telegram_id: chatId }).eq('id', byPhone.id);
        user = byPhone;
      } else {
        const { data: byTg } = await supabase.from('users').select('*').eq('telegram_id', chatId).single();
        if (byTg) {
          await supabase.from('users').update({ phone, name }).eq('id', byTg.id);
          user = { ...byTg, phone, name };
        } else {
          const { data: nu } = await supabase.from('users')
            .insert({ phone, name, role: 'customer', telegram_id: chatId, is_verified: true })
            .select().single();
          user = nu;
        }
      }

      sess.userId = user?.id;
      sess.userName = name;
      sess.step = 'await_location';

      bot.sendMessage(chatId,
        `Rahmat, ${name}! ✅ Raqamingiz saqlandi.\n\nEndi yetkazib berish manzilingizni yuboring (yoki keyinroq) 👇`,
        {
          reply_markup: {
            keyboard: [
              [{ text: '📍 Manzilni ulashish', request_location: true }],
              [{ text: '⏭ Keyinroq' }]
            ],
            resize_keyboard: true,
            one_time_keyboard: true
          }
        }
      );
      return;
    }

    // Manzil yuborilganda
    if (msg.location) {
      sess.userLat = msg.location.latitude;
      sess.userLon = msg.location.longitude;

      if (sess.userId) {
        await supabase.from('addresses').update({ is_active: false }).eq('user_id', sess.userId);
        await supabase.from('addresses').insert({
          user_id: sess.userId,
          label: 'Mening manzilim',
          address: `Shahrisabz (${sess.userLat.toFixed(4)}, ${sess.userLon.toFixed(4)})`,
          lat: sess.userLat,
          lon: sess.userLon,
          is_active: true
        });
      }

      if (sess.step === 'await_location') {
        askGender(chatId, sess);
      } else {
        bot.sendMessage(chatId, '📍 Manzilingiz yangilandi!');
      }
      return;
    }

    if (text === '🍽️ Restoranlar' || text === '/restaurants') {
      const { data: restaurants, error } = await supabase
        .from('restaurants').select('*,menu_items!inner(id)')
        .eq('menu_items.is_available', true).eq('is_open', true);
      if (error) return bot.sendMessage(chatId, 'Restoranlar yuklanmadi. Qayta urinib ko‘ring.');
      if (!restaurants.length) return bot.sendMessage(chatId, 'Hozir buyurtma qabul qiladigan restoran yo‘q.');

      let rList = restaurants || [];
      if (sess.userLat && sess.userLon) {
        rList = rList.map(r => ({
          ...r,
          dist: haversine(sess.userLat, sess.userLon, r.lat, r.lon)
        })).sort((a, b) => a.dist - b.dist);
      }

      const keyboard = rList.map(r => ([{
        text: `${r.emoji} ${r.name} ${r.dist ? `(${r.dist}km)` : ''} — ⭐${r.rating}`
      }]));
      keyboard.push([{ text: '🔙 Orqaga' }]);

      sess.step = 'choose_resto';
      sess.restoList = rList;

      bot.sendMessage(chatId, '🍽️ <b>Ochiq restoranlar:</b>', {
        parse_mode: 'HTML',
        reply_markup: { keyboard, resize_keyboard: true }
      });
    }

    else if (sess.step === 'choose_resto') {
      const chosen = sess.restoList?.find(r =>
        text.includes(r.name)
      );
      if (chosen) {
        sess.restoId = chosen.id;
        sess.restoName = chosen.name;
        sess.cart = {};

        bot.sendMessage(chatId,
          `<b>${chosen.emoji} ${chosen.name}</b>\n⭐ ${chosen.rating} · ${fmt(chosen.delivery_fee)} yetkazma · Min: ${fmt(chosen.min_order)}`,
          { parse_mode: 'HTML' }
        );
        await showCategories(chatId, sess);
      }
    }

    else if (sess.step === 'menu' && text.startsWith('📂 ')) {
      const catName = text.replace('📂 ', '');
      const cat = sess.categories?.find(c => c.name === catName);
      if (!cat) return;
      await showItems(chatId, sess, cat);
    }

    else if (text === '🔙 Menyuga qaytish') {
      if (sess.restoId) await showCategories(chatId, sess);
      else mainMenu(chatId);
    }

    else if (text === '🛒 Savatcha') {
      const items = Object.values(sess.cart);
      if (!items.length) {
        bot.sendMessage(chatId, '🛒 Savatcha bo\'sh. Restoran tanlang.');
        return;
      }
      const subtotal = items.reduce((s, i) => s + i.price * i.qty, 0);
      const resto = sess.restoList?.find(r => r.id === sess.restoId);
      const total = subtotal + (resto?.delivery_fee || 8000);
      const list = items.map(i => `• ${i.name} × ${i.qty} = ${fmt(i.price * i.qty)}`).join('\n');

      sess.step = 'confirm_order';
      sess.orderTotal = total;
      sess.orderSubtotal = subtotal;

      bot.sendMessage(chatId,
        `🛒 <b>Savatchingiz:</b>\n\n${list}\n\nYetkazma: ${fmt(resto?.delivery_fee || 8000)}\n<b>Jami: ${fmt(total)}</b>\n\nBuyurtma berishni tasdiqlaysizmi?`,
        {
          parse_mode: 'HTML',
          reply_markup: {
            keyboard: [
              [{ text: '✅ Tasdiqlash' }],
              [{ text: '❌ Bekor qilish' }]
            ],
            resize_keyboard: true
          }
        }
      );
    }

    else if (sess.step === 'confirm_order' && text === '✅ Tasdiqlash') {
      if (!sess.userId) {
        bot.sendMessage(chatId, '⚠️ Avval /start bosing');
        return;
      }
      const items = Object.values(sess.cart).map(i => ({
        id: i.id, name: i.name, price: i.price, qty: i.qty
      }));
      const resto = sess.restoList?.find(r => r.id === sess.restoId);

      const { data: order, error } = await supabase.from('orders').insert({
        user_id: sess.userId,
        restaurant_id: sess.restoId,
        items,
        subtotal: sess.orderSubtotal,
        discount: 0,
        delivery_fee: resto?.delivery_fee || 8000,
        total: sess.orderTotal,
        address: sess.userLat ? `${sess.userLat}, ${sess.userLon}` : 'Shahrisabz',
        lat: sess.userLat || SHAHRISABZ.lat,
        lon: sess.userLon || SHAHRISABZ.lon,
        payment_method: 'cash',
        stage: 0,
        status: 'Qabul qilindi'
      }).select().single();

      if (error) {
        bot.sendMessage(chatId, '❌ Xatolik yuz berdi. Qaytadan urinib ko\'ring.');
        return;
      }

      // Restoran egasiga xabar
      if (resto?.owner_telegram_id) {
        const itemsList = items.map(i => `• ${i.name} × ${i.qty}`).join('\n');
        bot.sendMessage(resto.owner_telegram_id,
          `🔔 <b>Yangi buyurtma #${order.id} (Telegram)</b>\n\n${itemsList}\n\n💰 Jami: ${fmt(sess.orderTotal)}\n💳 Naqd`,
          { parse_mode: 'HTML' }
        );
      }

      sess.cart = {};
      sess.step = 'start';

      bot.sendMessage(chatId,
        `🎉 <b>Buyurtma #${order.id} qabul qilindi!</b>\n\nTaxminiy vaqt: ~30 daqiqa\nKuzatish uchun saytga o'ting: ${process.env.FRONTEND_URL || 'https://jami1ov.github.io/shahfood-frontend/'}`,
        { parse_mode: 'HTML' }
      );
      mainMenu(chatId, '✅ Buyurtmangiz restoranga yuborildi!');
    }

    else if (text === '👤 Profil') {
      if (!sess.userId) {
        bot.sendMessage(chatId, '⚠️ Avval /start bosing');
        return;
      }
      const { count } = await supabase
        .from('orders')
        .select('id', { count: 'exact', head: true })
        .eq('user_id', sess.userId);

      const addr = (sess.userLat && sess.userLon)
        ? `${sess.userLat.toFixed(4)}, ${sess.userLon.toFixed(4)}`
        : 'Kiritilmagan (📍 Manzilim tugmasini bosing)';

      bot.sendMessage(chatId,
        `👤 <b>Profilingiz</b>\n\n` +
        `Ism: ${sess.userName || '—'}\n` +
        `🆔 ID: <code>${chatId}</code>\n` +
        `📦 Buyurtmalar soni: ${count || 0} ta\n` +
        `📍 Manzil: ${addr}`,
        { parse_mode: 'HTML' }
      );
    }

    else if (text === '📦 Buyurtmalarim') {
      const { data: orders } = await supabase
        .from('orders')
        .select('id, status, stage, total, created_at, restaurants(name)')
        .eq('user_id', sess.userId || '')
        .order('created_at', { ascending: false })
        .limit(5);

      if (!orders?.length) {
        bot.sendMessage(chatId, '📦 Hozircha buyurtmalar yo\'q.');
        return;
      }

      const ICONS = ['✅','👨‍🍳','🛵','🎉'];
      const list = orders.map(o =>
        `${ICONS[o.stage]} <b>#${o.id}</b> — ${o.restaurants?.name}\n${o.status} · ${fmt(o.total)}`
      ).join('\n\n');

      bot.sendMessage(chatId, `📦 <b>So'nggi buyurtmalar:</b>\n\n${list}`, { parse_mode: 'HTML' });
    }

    else if (text === '⏭ Keyinroq') {
      if (sess.step === 'await_location') {
        askGender(chatId, sess);
      } else {
        sess.step = 'start';
        mainMenu(chatId);
      }
    }

    else if (sess.step === 'await_gender' && (text === '👨 Erkak' || text === '👩 Ayol')) {
      const gender = text.includes('Erkak') ? 'male' : 'female';
      if (sess.userId) await supabase.from('users').update({ gender }).eq('id', sess.userId);
      sess.step = 'start';
      mainMenu(chatId, '✅ Ro\'yxatdan to\'liq o\'tdingiz! Endi buyurtma berishingiz mumkin. 🍽️');
    }

    else if (text === '🔙 Orqaga' || text === '❌ Bekor qilish') {
      sess.step = 'start';
      mainMenu(chatId);
    }
  });

  return bot;
};

module.exports = { initBot };
