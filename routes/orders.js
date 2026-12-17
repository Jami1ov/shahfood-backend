const router = require('express').Router();
const {randomInt} = require('node:crypto');
const supabase = require('../config/supabase');
const { auth, adminOnly } = require('../middleware/auth');

const STAGE_LABELS = ['Qabul qilindi', 'Tayyorlanmoqda', 'Tayyor, kuryer kutilmoqda', 'Yetkazildi'];

// Telegram bot xabarnoma (agar bot ulangan bo'lsa)
const notifyTelegram = async (chatId, message) => {
  if (!process.env.TELEGRAM_BOT_TOKEN || !chatId) return;
  try {
    const TelegramBot = require('node-telegram-bot-api');
    const bot = new TelegramBot(process.env.TELEGRAM_BOT_TOKEN);
    await bot.sendMessage(chatId, message, { parse_mode: 'HTML' });
  } catch (e) {
    console.error('Telegram xato:', e.message);
  }
};

// POST /api/orders — yangi buyurtma
router.post('/', auth, async (req, res) => {
  const {
    restaurant_id, items, subtotal, discount, delivery_fee,
    total, address, lat, lon, payment_method,
    promo_code, no_call, courier_note, estimated_minutes
  } = req.body;

  if (!items?.length) return res.status(400).json({ error: 'Buyurtma bo\'sh' });

  // Promo kodni tekshirish
  if (promo_code) {
    const { data: promo } = await supabase
      .from('promo_codes')
      .select('*')
      .eq('code', promo_code)
      .eq('is_active', true)
      .single();
    if (!promo) return res.status(400).json({ error: 'Promo kod yaroqsiz' });
    if (promo.used_count >= promo.max_uses)
      return res.status(400).json({ error: 'Promo kod tugagan' });
    await supabase
      .from('promo_codes')
      .update({ used_count: promo.used_count + 1 })
      .eq('code', promo_code);
  }

  const { data: order, error } = await supabase
    .from('orders')
    .insert({
      user_id: req.user.id,
      restaurant_id, items, subtotal, discount,
      delivery_fee, total, address, lat, lon,
      payment_method: payment_method || 'cash',
      promo_code, no_call, courier_note,
      estimated_minutes: estimated_minutes || 30,
      stage: 0, status: STAGE_LABELS[0]
    })
    .select().single();

  if (error) return res.status(500).json({ error: error.message });

  // Bonus ball qo'shish (har 100 so'mda 1 ball)
  const bonusEarned = Math.floor(subtotal / 100);
  await supabase.from('users')
    .update({ bonus_points: supabase.rpc('bonus_add', { amount: bonusEarned }) })
    .eq('id', req.user.id);

  // Restoran egasiga Telegram xabari
  const { data: resto } = await supabase
    .from('restaurants').select('name, owner_telegram_id').eq('id', restaurant_id).single();

  if (resto?.owner_telegram_id) {
    const itemsList = items.map(i => `• ${i.name} × ${i.qty}`).join('\n');
    await notifyTelegram(
      resto.owner_telegram_id,
      `🔔 <b>Yangi buyurtma #${order.id}!</b>\n\n${itemsList}\n\n💰 Jami: ${total.toLocaleString()} so'm\n📍 Manzil: ${address}\n💳 To'lov: ${payment_method}`
    );
  }

  res.json(order);
});

// GET /api/orders — foydalanuvchi buyurtmalari
router.get('/', auth, async (req, res) => {
  const { data, error } = await supabase
    .from('orders')
    .select('*, restaurants(name, emoji, bg_gradient), reviews(restaurant_rating)')
    .eq('user_id', req.user.id)
    .order('created_at', { ascending: false });
  if (error) return res.status(500).json({ error: error.message });
  res.json(data.map(({reviews,...order}) => {
    const review = Array.isArray(reviews) ? reviews[0] : reviews;
    return {...order, reviewed: !!review, rating: review?.restaurant_rating};
  }));
});

// GET /api/orders/:id
router.get('/:id(\\d+)', auth, async (req, res) => {
  const { data, error } = await supabase
    .from('orders')
    .select('*, restaurants(name, emoji, bg_gradient)')
    .eq('id', req.params.id)
    .single();
  if (error || !data || (data.user_id !== req.user.id && req.user.role !== 'admin'))
    return res.status(404).json({ error: 'Topilmadi' });
  if (data.user_id !== req.user.id || data.stage !== 2) delete data.delivery_code;
  res.json(data);
});

// PATCH /api/orders/:id/stage — holat yangilash (admin/courier/restaurant_owner)
router.patch('/:id(\\d+)/stage', auth, async (req, res) => {
  const stage = req.body.stage;
  if (!['admin', 'restaurant_owner'].includes(req.user.role))
    return res.status(403).json({error: 'Ruxsat yo‘q'});
  if (![1, 2].includes(stage))
    return res.status(400).json({error: 'Yetkazishni kuryer botda tasdiqlaydi'});
  const {data: current, error: lookupError} = await supabase.from('orders')
    .select('restaurant_id, restaurants(owner_telegram_id)').eq('id', req.params.id).maybeSingle();
  if (lookupError) return res.status(500).json({error: 'Buyurtma o‘qilmadi'});
  if (!current) return res.status(404).json({error: 'Topilmadi'});
  if (req.user.role !== 'admin' && (!req.user.telegram_id ||
      String(current.restaurants?.owner_telegram_id) !== String(req.user.telegram_id)))
    return res.status(403).json({error: 'Ruxsat yo‘q'});

  const newStage = stage;
  const {data: order, error} = await supabase.from('orders')
    .update({stage, status: STAGE_LABELS[stage], updated_at: new Date(),
      ...(stage===2 ? {delivery_code:String(randomInt(1000,10000))} : {})})
    .eq('id', req.params.id).eq('restaurant_id', current.restaurant_id).eq('stage', stage - 1)
    .select('*, users!user_id(name, telegram_id), restaurants(name, emoji)').maybeSingle();
  if (error) return res.status(500).json({error: 'Holat saqlanmadi'});
  if (!order) return res.status(409).json({error: 'Buyurtma holati o‘zgargan'});

  // Mijozga Telegram xabari
  const stageEmojis = ['✅', '👨‍🍳', '🛵', '🎉'];
  const stageMsg = [
    'Buyurtmangiz qabul qilindi va restoran tasdiqlashini kutmoqda',
    'Buyurtmangiz tayyorlanmoqda',
    'Buyurtmangiz tayyor — kuryer izlanmoqda',
    'Buyurtmangiz yetkazildi! Yoqimli ishtaha 🍽️'
  ];
  if (order.users?.telegram_id) {
    const msg = `${stageEmojis[newStage]} <b>Buyurtma #${order.id}</b>\n${order.restaurants?.emoji || '🍽️'} ${order.restaurants?.name || ''}\n\n${stageMsg[newStage]}`;
    await notifyTelegram(order.users.telegram_id, msg);
  }

  // Stage 2 ga o'tdi — barcha bo'sh kuryerlarga e'lon
  let notified = 0;
  if (newStage === 2) {
    try {
      const { broadcastToCouriers } = require('../kuryer_bot');
      const result = await broadcastToCouriers(req.app, order);
      notified = result?.sent || 0;
      console.log(`📣 Kuryerlarga e'lon: ${result?.sent || 0} ta yuborildi`);
    } catch (e) {
      console.error('Kuryer e\'loni xato:', e.message);
    }
  }

  res.json({id: order.id, stage, status: order.status, notified});
});

router.get('/courier/mine', auth, async (req, res) => {
  if (req.user.role !== 'courier' || !req.user.telegram_id) return res.sendStatus(403);
  const {data, error} = await supabase.from('orders')
    .select('id, restaurant_id, stage, status, items, address, total, created_at, restaurants(name,phone,emoji)')
    .eq('courier_telegram_id', req.user.telegram_id).eq('stage', 2);
  if (error) return res.sendStatus(500);
  res.json({orders: data, restaurants: []});
});

// GET /api/orders/restaurant/mine — restoran egasi yoki kuzatuvchi admin
router.get('/restaurant/mine', auth, async (req, res) => {
  if (!['restaurant_owner', 'admin'].includes(req.user.role))
    return res.status(403).json({ error: 'Ruxsat yo\'q' });

  // Admin uchun: barcha restoranlarni ko'rsatamiz (kuzatish rejimi)
  // Restoran egasi uchun: faqat unga biriktirilgan
  let restoQuery = supabase.from('restaurants').select('id, name, emoji');
  if (req.user.role === 'restaurant_owner') {
    if (!req.user.telegram_id) return res.sendStatus(403);
    restoQuery = restoQuery.eq('owner_telegram_id', req.user.telegram_id);
  } else {
    restoQuery = restoQuery.order('id');
  }
  const { data: myRestos, error: restaurantError } = await restoQuery;
  if (restaurantError) return res.sendStatus(500);

  if (!myRestos?.length) return res.json({ restaurants: [], orders: [], viewer: req.user.role });

  // Filter — agar admin restoran tanlasa, query parametrlari orqali
  const requestedId = req.query.restaurant_id ? Number(req.query.restaurant_id) : null;
  if (requestedId !== null && !myRestos.some(r => r.id === requestedId)) return res.sendStatus(403);
  const restoIds = requestedId ? [requestedId] : myRestos.map(r => r.id);

  const { data: orders, error: ordersError } = await supabase
    .from('orders')
    .select('id, restaurant_id, stage, status, items, address, total, created_at, restaurants(name,emoji)')
    .in('restaurant_id', restoIds)
    .order('created_at', { ascending: false })
    .limit(100);

  if (ordersError) return res.sendStatus(500);
  res.json({
    restaurants: myRestos,
    orders: orders || [],
    viewer: req.user.role,    // 'admin' (kuzatuvchi) yoki 'restaurant_owner' (haqiqiy egasi)
    selected_restaurant_id: requestedId
  });
});

// POST /api/orders/:id/review — sharh
router.post('/:id(\\d+)/review', auth, async (req, res) => {
  const { restaurant_rating, courier_rating, tags, comment } = req.body;

  const { data: order } = await supabase
    .from('orders').select('*').eq('id', req.params.id).single();
  if (!order || order.user_id !== req.user.id)
    return res.status(404).json({ error: 'Buyurtma topilmadi' });
  if (order.stage !== 3)
    return res.status(400).json({ error: 'Faqat yetkazilgan buyurtmani baholash mumkin' });

  const valid = value => Number.isInteger(value) && value >= 1 && value <= 5;
  if (!valid(restaurant_rating) || (courier_rating != null && !valid(courier_rating)))
    return res.status(400).json({error: 'Bahoni tekshiring'});
  const {data: existing,error: lookupError} = await supabase.from('reviews')
    .select('id').eq('order_id',order.id).limit(1);
  if (lookupError) return res.sendStatus(500);
  if (existing.length) return res.status(409).json({error:'Avval baholangan'});
  const { data: review, error } = await supabase
    .from('reviews')
    .insert({
      order_id: order.id,
      user_id: req.user.id,
      restaurant_id: order.restaurant_id,
      restaurant_rating, courier_rating, tags, comment
    })
    .select().single();
  if (error) return res.status(500).json({ error: error.message });

  // Restoran reytingini yangilash
  const { data: allReviews } = await supabase
    .from('reviews')
    .select('restaurant_rating')
    .eq('restaurant_id', order.restaurant_id);

  if (!allReviews?.length) return res.json(review);
  const avg = allReviews.reduce((s, r) => s + r.restaurant_rating, 0) / allReviews.length;
  await supabase.from('restaurants').update({
    rating: +avg.toFixed(1),
    review_count: allReviews.length
  }).eq('id', order.restaurant_id);

  res.json(review);
});

// ── ADMIN ──────────────────────────────────────

// GET /api/orders/admin/all
router.get('/admin/all', auth, adminOnly, async (req, res) => {
  const { stage, restaurant_id } = req.query;
  let query = supabase
    .from('orders')
    .select('*, users!user_id(name, phone), restaurants(name)')
    .order('created_at', { ascending: false })
    .limit(100);
  if (stage !== undefined) query = query.eq('stage', +stage);
  if (restaurant_id) query = query.eq('restaurant_id', +restaurant_id);
  const { data, error } = await query;
  if (error) return res.status(500).json({ error: error.message });
  res.json(data);
});

module.exports = router;
