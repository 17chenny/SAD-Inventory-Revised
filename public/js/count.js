// Revised UI-04: use existing common.js helpers, display new workflow data.
const countId = new URLSearchParams(location.search).get('id');
let data;
function safe(v){return esc(v==null?'':String(v));}
function field(k,v){return `<dt>${safe(k)}</dt><dd>${v}</dd>`;}
function render(){
 const c=data.count, legacy=c.workflow_version===1;
 document.getElementById('title').textContent=`盤點單明細 ${c.count_no}`;
 document.getElementById('info').innerHTML=[field('名稱',safe(c.name)),field('類別',safe(c.count_type)),field('盤點人員',safe(c.counter_name)),field('狀態',badge(c.status)),field('進度',`已盤 ${c.counted_count}／${c.line_count}；${legacy?'舊版結案':`已完成 ${c.completed_count}／${c.line_count}`}`),field('建立人',safe(c.created_by_name)),field('建立時間',safe(shortTime(c.created_at))),field('結案人',safe(c.closed_by_name)),field('結案時間',safe(shortTime(c.closed_at))),field('盤盈／盤虧',(data.manager||(c.gain_count!==null&&c.loss_count!==null)?`${c.gain_count}／${c.loss_count}`:"盲盤隱藏"))].join('');
 document.getElementById('actions').innerHTML=data.can_close?'<button id="close-count">結案</button>':(data.manager&&c.status==='盤點中'?'所有項目完成後才可結案':'');
 document.getElementById('op-head').hidden=false;document.getElementById('op-head').textContent='狀態／操作';
 document.getElementById('rows').innerHTML=data.lines.map(l=>{
  const edit=l.can_enter;
  const opts=l.attempts.map(a=>`<option value="${a.id}">${safe(a.source)}：${a.qty}（${safe(a.user_name||'不明')}）</option>`).join('');
  const staff=data.staff.filter(u=>u.id!==l.attempts.at(-1)?.user_id).map(u=>`<option value="${u.id}">${safe(u.emp_no)} ${safe(u.name)}</option>`).join('');
  const controls=(edit?'<button data-action="save" class="small">提交盤點</button>':'')+(l.can_assign?`<div><select name="assigned_user_id"><option value="">選擇覆盤人員</option>${staff}</select><input name="assign_reason" placeholder="指派／退回理由" maxlength="100"><button data-action="assign" class="small">${l.line_status==='待核准'?'退回重數':'指派覆盤'}</button></div>`:'')+(l.can_approve?`<div><select name="attempt_id"><option value="">選擇採用歷程</option>${opts}</select><input name="approve_reason" placeholder="核准理由" maxlength="100"><button data-action="approve" class="small">核准並調帳</button></div>`:'');
  const history=`<details><summary>歷程（${l.attempts.length}）</summary>${legacy?'舊版：只保留當時已知結果，無新版核准紀錄。':''}<div>${l.attempts.map((a,i)=>`<p>第${i+1}次 ${safe(a.source)}｜${a.qty}｜${safe(a.user_name||'不明')}｜${safe(a.created_at)}｜${safe(a.reason)} ${l.accepted_attempt_id===a.id?'［採用］':''}</p>`).join('')}${l.reviews.map(r=>`<p>${safe(r.action)}｜${safe(r.reviewer_name)}｜${safe(r.created_at)}｜${safe(r.reason)} ${r.assigned_name?'→ '+safe(r.assigned_name):''}</p>`).join('')}</div></details>`;
  return `<tr data-id="${l.id}"><td>${safe(l.location)}</td><td>${safe(l.item_no)}</td><td>${safe(l.name)}</td><td>${safe(l.spec)}</td><td>${safe(l.unit)}</td><td>${l.blind?"盲盤隱藏":l.book}</td><td>${edit?'<input name="counted_qty" type="number" min="0" max="99999" placeholder="實盤">':(l.counted_qty??'')}</td><td>${l.blind?"盲盤隱藏":signed(l.diff)}</td><td>${edit?'<input name="remark" maxlength="100" placeholder="' +(l.blind?"盤點說明（必填）":"差異原因")+ '">':safe(l.remark)}</td><td>${safe(l.counted_by_name)}</td><td>${safe(shortTime(l.counted_at))}</td><td>${safe(l.line_status)} ${l.recheck_user_id&&!l.blind?'（覆盤指派：'+safe(l.reviews.at(-1)?.assigned_name)+'）':''}${controls}${l.blind?"<p>盲盤期間不顯示歷程</p>":history}</td></tr>`;
 }).join('');
}
async function load(){data=await api('GET','/api/counts/'+encodeURIComponent(countId));render();}
document.getElementById('rows').addEventListener('click',async e=>{
 const b=e.target.closest('button[data-action]');if(!b)return;
 const tr=b.closest('tr[data-id]'), root='/api/count-lines/'+tr.dataset.id, get=n=>tr.querySelector(`[name="${n}"]`)?.value;
 try{let result; b.disabled=true;
 if(b.dataset.action==='save')result=await api('PUT',root,{counted_qty:get('counted_qty'),remark:get('remark')});
 if(b.dataset.action==='assign')result=await api('PUT',root+'/assign',{assigned_user_id:get('assigned_user_id'),reason:get('assign_reason')});
 if(b.dataset.action==='approve'){if(!confirm('核准後立即調整帳面，確認採用結果？'))return;result=await api('PUT',root+'/approve',{attempt_id:get('attempt_id'),reason:get('approve_reason')});}
 await load();showMessage(result.message,'ok');
 }catch(err){showMessage(err.message,'error');}finally{b.disabled=false;}
});
document.getElementById('actions').addEventListener('click',async e=>{if(!e.target.closest('#close-count'))return;if(!confirm('確定結案？已核准項目不再調帳。'))return;try{const r=await api('PUT',`/api/counts/${encodeURIComponent(countId)}/close`);await load();showMessage(r.message,'ok');}catch(err){showMessage(err.message,'error');}});
initPage().then(load).catch(err=>showMessage(err.message,'error'));
