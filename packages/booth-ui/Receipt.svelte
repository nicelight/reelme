<script lang="ts">
  let {number,photo = false,onrepeat,onnext}: {number:number;photo?:boolean;onrepeat:()=>void;onnext:()=>void} = $props();
</script>
<section class="narrow receipt" aria-live="polite">
    <div>
      <p class="eyebrow">{photo ? 'ФОТОГРАФИЯ ПРИНЯТА' : 'ФОТОГРАФИИ ПРИНЯТЫ'}</p>
      <h1>Ищите {photo ? 'фото' : 'видео'} под номером <span class="visitor-number">{String(number).padStart(3, '0')}</span> на промоэкране</h1>
    </div>
    <button class="primary receipt-repeat" onclick={onrepeat}>Еще фотосессия сюжета</button>
    <button class="receipt-next" onclick={onnext} aria-label="Следующий посетитель"></button>
  </section>
<style>
  .receipt { width:100%;margin:0 auto;text-align:center; max-width:1360px; align-self:stretch; display:grid; grid-template-rows:1fr auto; align-items:center; justify-items:center; gap:clamp(20px,4svh,48px); }
  .receipt .eyebrow { color:#e1c9d9;line-height:1.55;letter-spacing:.15em;font-weight:650;font-size:22px; margin-bottom:32px; }
  .receipt h1 { line-height:1.35;letter-spacing:-.035em;font-weight:600;font-size:clamp(40px,6vw,80px); }
  .receipt .visitor-number { display:block;line-height:1;font-weight:700;font-variant-numeric:tabular-nums;color:#f5b0d8; font-size:clamp(160px,32vw,360px); margin:40px 0; }
  .receipt-next { position:fixed; inset:0; z-index:1; width:100%; height:100%; padding:0; border:0; border-radius:0; background:transparent; }
  .receipt-next:focus-visible { outline:3px solid #f5b0d8; outline-offset:-8px; }
  .receipt > .receipt-repeat { background:#f5b0d8;color:#281324;border:1px solid #f5b0d8;position:relative; z-index:2; width:min(100%,440px); min-height:clamp(56px,9svh,80px); margin:0; border-radius:12px; font-size:clamp(20px,2.5vw,30px); font-weight:700; }
  @media(hover:hover) and (pointer:fine) { .receipt-repeat:hover { background:#ffc8e7; } }
  @media(max-height:800px) and (min-width:601px) {
    .receipt h1 { font-size:min(6vw,8svh); }
    .receipt .visitor-number { font-size:min(32vw,40svh); margin:24px 0; }
    .receipt .eyebrow { margin-bottom:24px; }
  }
  @media(max-width:600px) {
    .receipt .eyebrow { font-size:18px; }
    .receipt .visitor-number { margin:24px 0; }
  }
</style>
