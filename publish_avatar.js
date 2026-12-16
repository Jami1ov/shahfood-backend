const {readFile} = require('node:fs/promises');
module.exports = async (name, token, username) => {
  if (!token) return;
  const api = 'https://api.telegram.org/bot' + token + '/';
  try {
    const me = (await (await fetch(api+'getMe')).json()).result;
    if (me.username.toLowerCase() !== username) return;
    const current = (await (await fetch(api+'getUserProfilePhotos?user_id='+me.id+'&limit=1')).json()).result;
    if (current.total_count !== 0) return;
    const body = new FormData();
    body.append('photo', JSON.stringify({type:'static',photo:'attach://avatar'}));
    body.append('avatar',new Blob([await readFile(__dirname+'/'+name+'.jpg')],{type:'image/jpeg'}),'avatar.jpg');
    const response = await fetch(api+'setMyProfilePhoto',{method:'POST',body});
    console.log(name,'avatar',response.status);
  } catch { console.error(name,'avatar update failed'); }
};
