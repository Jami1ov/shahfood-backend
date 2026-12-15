const test = require('node:test');
const assert = require('node:assert/strict');
const {createHmac}=require('node:crypto');
const verify=require('../telegram_identity');
const key=createHmac('sha256','WebAppData').update('test').digest();
function signed(age) {
  const date=Math.floor(Date.now()/1000)-age;
  const user=JSON.stringify({id:42,first_name:'Ali & Vali'});
  const hash=createHmac('sha256',key).update('auth_date='+date+'\nuser='+user).digest('hex');
  return new URLSearchParams({user,auth_date:date,hash}).toString();
}
test('Telegram login requires a fresh signed identity for this bot',()=>{
  const raw=signed(0);
  assert.equal(verify(raw,'test'),42);
  for (const bad of [raw+'&user=1',raw.replace('Ali','Bob'),signed(610),signed(-90),'']) {
    assert.equal(verify(bad,'test'),null);
  }
  assert.equal(verify(raw,'other'),null);
});
