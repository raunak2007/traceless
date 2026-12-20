import { createServer } from 'node:http';
const page = (title, body) => `<!doctype html><meta charset=utf-8><title>${title}</title><style>body{font:16px system-ui;margin:40px;max-width:800px}label{display:block;margin:12px 0}input,select,button{font:inherit;padding:6px}</style>${body}`;
const P = {
  '/settings': page('Settings', `<h1>Settings</h1><label><input type=checkbox id=dark> Dark mode</label><label><input type=checkbox id=mail checked> Email updates</label><label>Language <select id=language><option>English<option>French<option>Spanish</select></label><button onclick="window.saved={dark:dark.checked,mail:mail.checked,lang:language.value};out.textContent='Settings saved'">Save</button><p id=out></p>`),
  '/form': page('Contact details', `<h1>Contact details</h1><label>Full name <input id=n></label><label>City <input id=c></label><label>Phone <input id=p></label><button onclick="window.saved={n:n.value,c:c.value,p:p.value};out.textContent='Details saved'">Save details</button><p id=out></p>`),
  '/shop': page('Shop', `<h1>Lamps</h1><div id=l></div><p id=out>Cart: empty</p><script>for(const [n,p] of [['Aster lamp',42],['Birch lamp',19],['Cedar lamp',65]]){const d=document.createElement('p');d.innerHTML=n+' $'+p+' <button aria-label="Add '+n+' to cart">Add</button>';d.querySelector('button').onclick=()=>{window.saved=n;out.textContent='Cart: '+n};l.append(d)}</script>`),
  '/docs': page('Docs', `<h1>Docs</h1><a href=/docs/install>Install</a> <a href=/docs/limits>Limits</a> <a href=/docs/faq>FAQ</a>`),
  '/docs/limits': page('Limits', `<h1>Limits</h1><p>The maximum upload size is 37 MB.</p><a href=/docs>Back</a>`),
  '/docs/install': page('Install', '<h1>Install</h1><p>Run the installer.</p><a href=/docs>Back</a>'),
  '/docs/faq': page('FAQ', '<h1>FAQ</h1><p>No questions yet.</p><a href=/docs>Back</a>'),
  '/plans': page('Plans', `<h1>Plans</h1><div role=tablist><button role=tab aria-selected=true onclick="show(0,this)">Monthly</button> <button role=tab aria-selected=false onclick="show(1,this)">Yearly</button></div><p id=out>Team plan: $12 per month</p><script>function show(i,t){document.querySelectorAll('[role=tab]').forEach(e=>e.setAttribute('aria-selected',e===t));out.textContent=['Team plan: $12 per month','Team plan: $115 per year'][i]}</script>`),
  '/people': page('People', `<h1>People</h1><label>Filter <input id=q type=search></label><ul id=l></ul><script>const d=[['Mina Cole','Oslo'],['Ravi Shah','Quito'],['Jon Beck','Turin'],['Lea Roth','Hanoi']];q.oninput=()=>{l.innerHTML=q.value.length<3?'':d.filter(p=>p[0].toLowerCase().includes(q.value.toLowerCase())).map(p=>'<li>'+p[0]+', office: '+p[1]).join('')}</script><p>Type at least three letters to search.</p>`),
  '/delivery': page('Delivery', `<h1>Delivery</h1><label><input type=radio name=s value=standard checked> Standard, 5 days, free</label><label><input type=radio name=s value=express> Express, 2 days, $6</label><label><input type=radio name=s value=courier> Courier, same day, $20</label><label>Note for the driver <textarea id=note></textarea></label><button onclick="window.saved={s:document.querySelector('[name=s]:checked').value,note:note.value};out.textContent='Delivery choice saved'">Save choice</button><p id=out></p>`),
  '/team': page('Team', '<h1>Team</h1><a href=/team/design>Design</a> <a href=/team/support>Support</a>'),
  '/team/design': page('Design', '<h1>Design</h1><p>Lead: Noor Haddad</p><a href=/team>Back</a>'),
  '/team/support': page('Support', '<h1>Support</h1><a href=/team/support/hours>Opening hours</a> <a href=/team>Back</a>'),
  '/team/support/hours': page('Opening hours', '<h1>Opening hours</h1><p>Support is open from 08:30 to 16:45.</p><a href=/team/support>Back</a>'),
  '/todo': page('Tasks', `<h1>Tasks</h1><label>New task <input id=t></label><button onclick="if(t.value){add(t.value,false);t.value=''}">Add task</button><ul id=l></ul><script>window.saved=[];function add(n,d){const o={n,d};saved.push(o);const i=document.createElement('li'),b=document.createElement('label'),c=document.createElement('input');c.type='checkbox';c.checked=d;c.onchange=()=>{o.d=c.checked};b.append(c,' '+n);i.append(b);l.append(i)}add('Water plants',false);add('Call bank',false)</script>`),
  '/trains': page('Trains', `<h1>Trains</h1><label>Destination <select id=d><option>Choose<option>Bergen<option>Malmo<option>Tampere</select></label><button onclick="out.textContent={Bergen:'Next train: 14:05, platform 3',Malmo:'Next train: 15:20, platform 8',Tampere:'Next train: 13:50, platform 1'}[d.value]??'Choose a destination'">Show trains</button><p id=out></p>`),
};
export const TASKS = [
  { name: 'settings', path: '/settings', goal: 'Turn on dark mode, turn off email updates, set the language to French, then save.', check: (s) => s?.dark === true && s.mail === false && s.lang === 'French' },
  { name: 'form', path: '/form', goal: 'Fill in full name Ada Park, city Lisbon and phone 5550142, then save the details.', check: (s) => s?.n === 'Ada Park' && s.c === 'Lisbon' && s.p === '5550142' },
  { name: 'shop', path: '/shop', goal: 'Add the cheapest lamp to the cart.', check: (s) => s === 'Birch lamp' },
  { name: 'lookup', path: '/docs', goal: 'Find the maximum upload size in the docs and answer with it.', check: (_, a) => /37/.test(a) },
  { name: 'tabs', path: '/plans', goal: 'What does the Team plan cost per year?', check: (_, a) => /115/.test(a) },
  { name: 'filter', path: '/people', goal: 'Which office does Ravi Shah work in?', check: (_, a) => /Quito/i.test(a) },
  { name: 'delivery', path: '/delivery', goal: 'Choose the 2 day delivery, leave the driver the note Ring twice, and save the choice.', check: (s) => s?.s === 'express' && s.note === 'Ring twice' },
  { name: 'two links', path: '/team', goal: 'When does support close?', check: (_, a) => /16:45|4:45/.test(a) },
  // Held out: the prompt and action format were never tuned on these two.
  { name: 'todo', heldOut: true, path: '/todo', goal: 'Mark Call bank as finished and add a new task called Buy stamps.', check: (s) => s?.length === 3 && !s[0].d && s[1].d && s[2].n === 'Buy stamps' },
  { name: 'trains', heldOut: true, path: '/trains', goal: 'Which platform does the next train to Malmo leave from?', check: (_, a) => /\b8\b/.test(a) },
];
export async function serve(extra = {}) {
  const all = { ...P, ...extra };
  const s = createServer((q, r) => {
    const body = all[new URL(q.url, 'http://x').pathname];
    r.writeHead(body ? 200 : 404, { 'content-type': 'text/html', 'cache-control': 'max-age=3600' }); r.end(body ?? 'Not found');
  });
  await new Promise((r) => s.listen(0, '127.0.0.1', r));
  return { base: `http://127.0.0.1:${s.address().port}`, close: () => { s.closeAllConnections(); s.close(); } };
}
export const saved = async (b) => (await b.send('Runtime.evaluate', { expression: 'window.saved', returnByValue: true })).result.value;
