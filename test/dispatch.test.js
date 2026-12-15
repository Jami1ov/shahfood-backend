const {test} = require('node:test');
const assert = require('node:assert/strict');
const EventEmitter = require('node:events');
const express = require('express');
const jwt = require('jsonwebtoken');

const db = {
  users: ['customer','courier','courier','restaurant_owner','restaurant_owner'].map((role,i) =>
    ({id:i+1,telegram_id:i+1,role,is_available:true})),
  restaurants: [{id:7,owner_telegram_id:4},{id:8,owner_telegram_id:5}],
  orders: [{id:10,restaurant_id:7,restaurants:{owner_telegram_id:4},stage:0,items:[],courier_telegram_id:null}]
};

// Evaluate filters at write time, as for a conditional database update.
function from(table) {
  const filters = [];
  let changes;
  function run() {
    return db[table].filter(row=>filters.every(f=>f(row))).map(row=>({...Object.assign(row,changes)}));
  }
  return {
    select(){return this},
    update(fields){changes=fields;return this},
    eq(key,value){filters.push(row=>String(row[key])===String(value));return this},
    is(key,value){filters.push(row=>row[key]===value);return this},
    single(){return Promise.resolve({data:run()[0]})},
    maybeSingle(){return this.single()},
    then(resolve){resolve({data:run()})}
  };
}
class FakeBot extends EventEmitter {
  answers = [];
  onText(pattern,handler){this.start=handler}
  async sendMessage(){}
  async editMessageReplyMarkup(){}
  async editMessageText(){}
  answerCallbackQuery(id,{text}){this.answers.push(text)}
}
require.cache[require.resolve('../config/supabase')] = {exports:{from}};
require.cache[require.resolve('node-telegram-bot-api')] = {exports:FakeBot};
process.env.JWT_SECRET='local-only-test';
process.env.KURYER_BOT_TOKEN='test';
delete process.env.TELEGRAM_BOT_TOKEN;
const app=express();
app.use(express.json());
app.use('/orders',require('../routes/orders'));

test('only the right owner can advance an order and each step runs once',async t=>{
  const server=app.listen(0,'127.0.0.1');
  t.after(()=>server.close());
  await new Promise(resolve=>server.once('listening',resolve));
  async function request(userId,stage) {
    const url='http://127.0.0.1:'+server.address().port+'/orders/';
    const token=jwt.sign({userId},process.env.JWT_SECRET);
    const response=await fetch(url+(stage?'10/stage':'restaurant/mine?restaurant_id=8'),{
      method:stage?'PATCH':'GET',
      headers:{Authorization:'Bearer '+token,'Content-Type':'application/json'},
      body:stage?JSON.stringify({stage}):undefined
    });
    await response.text();
    return response.status;
  }
  assert.equal(await request(4),403);
  assert.equal(await request(5,1),403);
  assert.equal(await request(1,1),403);
  assert.equal(await request(4,2),409);
  assert.equal(await request(4,1),200);
  assert.deepEqual((await Promise.all([request(4,2),request(4,2)])).sort(),[200,409]);
  assert.equal(await request(4,3),400);
});

test('courier permissions, availability and simultaneous pickup',async ()=>{
  db.orders[0].stage=2;
  require('../kuryer_bot').initKuryerBot(app);
  const bot=app.get('kuryerBot');
  const msg=id=>({chat:{id,type:'private'}});
  const claim=id=>bot.listeners('callback_query')[0]({from:{id},message:msg(id),data:'take_10'});
  for(const id of [1,2,3]) await bot.start(msg(id));
  await claim(1);
  assert.equal(db.orders[0].courier_telegram_id,null);
  const toggle=text=>bot.listeners('message')[0]({...msg(2),text});
  await toggle("🟢 Bo'shman");
  assert.equal(db.users[1].is_available,false);
  await claim(2);
  assert.equal(db.orders[0].courier_telegram_id,null);
  await toggle('🔴 Bandman');
  assert.equal(db.users[1].is_available,true);
  await Promise.all([claim(2),claim(3)]);
  assert.equal(bot.answers.filter(x=>x.includes('Sizga biriktirildi')).length,1);
  assert.ok([2,3].includes(db.orders[0].courier_telegram_id));
});
