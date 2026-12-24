/* Day / night switch. Saved in localStorage; day is the default. Pages read the saved value in an inline script before paint. */
(function(){
  var root=document.documentElement,KEY='theme',timer=0;
  var ICONS='<svg class="moon" viewBox="0 0 24 24" aria-hidden="true"><path d="M20.5 14.2A8.5 8.5 0 0 1 9.8 3.5a8.5 8.5 0 1 0 10.7 10.7z"/></svg><svg class="sun" viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="4"/><path d="M12 2.5v2.2M12 19.3v2.2M2.5 12h2.2M19.3 12h2.2M5.3 5.3l1.5 1.5M17.2 17.2l1.5 1.5M5.3 18.7l1.5-1.5M17.2 6.8l1.5-1.5"/></svg>';
  function current(){return root.getAttribute('data-theme')==='dark'?'dark':'light'}
  function label(){var d=current()==='dark';document.querySelectorAll('.theme-btn').forEach(function(b){b.setAttribute('aria-label',d?'Switch to day mode':'Switch to night mode');b.title=d?'Day mode':'Night mode';if(!b.firstChild)b.innerHTML=ICONS})}
  function apply(t,animate){
    if(animate){root.classList.add('theming');clearTimeout(timer);timer=setTimeout(function(){root.classList.remove('theming')},700)}
    if(t==='dark')root.setAttribute('data-theme','dark');else root.removeAttribute('data-theme');
    label();window.dispatchEvent(new CustomEvent('themechange',{detail:t}));
  }
  function toggle(){var t=current()==='dark'?'light':'dark';try{localStorage.setItem(KEY,t)}catch(e){}apply(t,true)}
  document.addEventListener('click',function(e){var b=e.target.closest&&e.target.closest('.theme-btn');if(b){e.preventDefault();toggle()}});
  window.atomicTheme={toggle:toggle,get:current};
  if(document.readyState==='loading')document.addEventListener('DOMContentLoaded',label);else label();
})();
