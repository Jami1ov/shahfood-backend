const {test} = require('node:test');
const assert = require('node:assert/strict');
const EventEmitter = require('node:events');
const express = require('express');
const jwt = require('jsonwebtoken');

const db = {
  reviews:[],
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
    insert(value){
      const id=db[table].length+100;
      db[table].push({id,...value,...(table==="orders"?{courier_telegram_id:null,courier_on_route_at:null,users:{telegram_id:1}}:{})});
      return this.eq("id",id);
    },
    limit(){return this},
    gte(key,value){filters.push(row=>new Date(row[key])>=new Date(value));return this},
    order(){return this},
    not(key,op,value){filters.push(row=>row[key]!==value);return this},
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
  messages=[];
  async sendLocation(){}
  async sendMessage(id,text){return {message_id:this.messages.push({id,text})}}
  async editMessageReplyMarkup(){}
  async editMessageText(){}
  answerCallbackQuery(id,{text}={}){this.answers.push(text)}
}
require.cache[require.resolve('../config/supabase')] = {exports:{from,rpc:()=>0}};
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
  db.orders[0].delivery_code='1234';
  db.orders[0].updated_at=new Date(0);
  require('../kuryer_bot').initKuryerBot(app);
  const bot=app.get('kuryerBot');
  const msg=id=>({chat:{id,type:'private'}});
  const claim=id=>bot.listeners('callback_query')[0]({from:{id},message:msg(id),data:'take_10'});
  for(const id of [1,2,3]) await bot.start(msg(id));
  await claim(1);
  assert.equal(db.orders[0].courier_telegram_id,null);
  const toggle=text=>bot.listeners('message')[0]({...msg(2),text});
  await toggle('🔴 Bandman (ish qabul qilmayman)');
  await toggle('🔴 Bandman');
  assert.match(bot.messages.at(-1).text,/Band.*kelmaydi/);
  assert.equal(db.users[1].is_available,false);
  await claim(2);
  assert.equal(db.orders[0].courier_telegram_id,null);
  await toggle("🟢 Bo'shman (ish qabul qilaman)");
  await toggle("🟢 Bo'shman");
  assert.match(bot.messages.at(-1).text,/Bo'sh.*keladi/);
  assert.equal(db.users[1].is_available,true);
  await Promise.all([claim(2),claim(3)]);
  assert.equal(bot.answers.filter(x=>x.includes('Sizga biriktirildi')).length,1);
  assert.ok([2,3].includes(db.orders[0].courier_telegram_id));
});

test('order, kitchen, dispatch, location, customer code and review',async t=>{
  const server=app.listen(0,'127.0.0.1');
  t.after(()=>server.close());
  await new Promise(resolve=>server.once('listening',resolve));
  const bot=app.get('kuryerBot') || (require('../kuryer_bot').initKuryerBot(app),app.get('kuryerBot'));
  const customer=new FakeBot();
  app.set('bot',customer);
  const chat={id:2,type:'private'};
  await bot.start({chat});
  async function request(userId,path,body,status=200){
    const response=await fetch('http://127.0.0.1:'+server.address().port+'/orders/'+path,{
      method:path.endsWith('stage')?'PATCH':'POST',
      headers:{Authorization:'Bearer '+jwt.sign({userId},process.env.JWT_SECRET),'Content-Type':'application/json'},
      body:JSON.stringify(body)
    });
    const data=await response.json();
    assert.equal(response.status,status,JSON.stringify(data));
    return data;
  }
  const {id}=await request(1,'',{restaurant_id:7,items:[{qty:1,name:'Manti',price:22000}],
    subtotal:22000,total:29000,delivery_fee:7000,address:'Test',lat:39,lon:67});
  const row=db.orders.find(x=>x.id===id);
  row.restaurants=db.restaurants[0];
  db.users[1].is_available=false;
  db.users[2].is_available=false;
  for(const stage of [1,2]) await request(4,id+'/stage',{stage});
  const code=row.delivery_code;
  assert.match(code,/^\d{4}$/);
  assert.ok(!bot.messages.some(m=>m.text.includes('Yangi buyurtma #'+id)));
  await bot.listeners('message')[0]({chat,text:"🟢 Bo'shman"});
  const offer=bot.messages.at(-1);
  assert.equal(offer.id,2);
  assert.ok(offer.text.includes('Yangi buyurtma #'+id));
  assert.ok(!offer.text.includes('Test'));
  assert.equal(row.delivery_code,code);
  assert.ok(customer.messages.some(m=>m.id===1 && m.text.includes(row.delivery_code)));
  for(const action of ['take','route','deliver']) await bot.listeners('callback_query')[0]({
    from:{id:2},message:{chat},data:action+'_'+id
  });
  const send=body=>bot.listeners('message')[0]({chat,...body});
  await send({location:{latitude:39,longitude:67}});
  await send({text:'0000'});
  assert.equal(row.stage,2);
  await send({text:row.delivery_code});
  assert.equal(row.stage,3);
  await request(1,id+'/review',{restaurant_rating:5,courier_rating:4});
  await request(1,id+'/review',{restaurant_rating:5},409);
  assert.equal(db.reviews.length,1);
  assert.equal(db.restaurants[0].rating,5);
});
