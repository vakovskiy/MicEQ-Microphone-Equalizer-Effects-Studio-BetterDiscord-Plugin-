/**
 * @name MicEQ
 * @author vakovskiy
 * @authorId 0
 * @description Локальное изменение голоса и экспериментальный RVC v2 внутри Discord. Без сервера и VCClient.
 * @version 3.0.0
 */

const NAME = "MicEQ";
const BANDS = [31, 62, 125, 250, 500, 1000, 2000, 4000, 8000, 16000];
const BAND_LABELS = ["31", "62", "125", "250", "500", "1k", "2k", "4k", "8k", "16k"];
const zeros = () => Array(10).fill(0);

const DEFAULTS = {
    enabled: true,
    pitch: 0, warmth: 0, presence: 0, eqEnabled: false, mode: "clean",
    aiBlockMs: 1000, aiTone: 0,
    preamp: 0,        // dB
    eq: zeros(),      // dB на полосу
    hp: 80,           // Hz, фильтр низов
    lp: 20000,        // Hz, фильтр верхов
    gate: -90,        // dB, -90 = выкл
    compThresh: 0,    // dB
    compRatio: 1,     // 1 = выкл
    bits: 16,         // 16 = выкл
    down: 1,          // 1 = выкл (децимация частоты дискретизации)
    drive: 0,         // 0 = выкл (дисторшн)
    out: 0,           // dB, выходная громкость (перед лимитером)
    ceiling: -12,     // dBFS, жёсткий потолок громкости (защита слуха)
    monVol: 0.4,      // громкость самопрослушивания в тесте
    ns: "off",        // шумоподавление: off | browser
    ec: false,        // эхоподавление браузера
    bridgeIn: "",     // микрофон для моста
    bridgeOut: ""     // виртуальный кабель (CABLE Input)
};

const PRESETS = [["Чистый голос", {mode:"clean"}], ["Глубокий", {mode:"voice", pitch:-4,warmth:4}], ["Светлый", {mode:"voice",pitch:4,presence:3}], ["Студийный", {mode:"voice",pitch:0,warmth:2,presence:2,compThresh:-20,compRatio:2}]];

const SLIDERS = [
    { key: "preamp", label: "Предусилитель", min: -20, max: 30, step: 0.5, unit: " dB" },
    { key: "hp", label: "Фильтр низов (HP)", min: 20, max: 1000, step: 1, unit: " Hz" },
    { key: "lp", label: "Фильтр верхов (LP)", min: 1000, max: 20000, step: 50, unit: " Hz" },
    { key: "gate", label: "Шумоподавитель (гейт)", min: -90, max: -20, step: 1, unit: " dB", off: v => v <= -90 },
    { key: "compThresh", label: "Компрессор: порог", min: -60, max: 0, step: 1, unit: " dB", off: v => v >= 0 },
    { key: "compRatio", label: "Компрессор: степень", min: 1, max: 20, step: 0.5, unit: ":1", off: v => v <= 1 },
    { key: "out", label: "Выходная громкость", min: -20, max: 20, step: 0.5, unit: " dB" },
    { key: "ceiling", label: "🛡 Потолок громкости (защита слуха)", min: -30, max: -3, step: 1, unit: " dBFS" },
    { key: "monVol", label: "Громкость самопрослушивания (тест)", min: 0, max: 1, step: 0.05, unit: "" }
];

const clamp = (v, a, b) => Math.min(b, Math.max(a, v));
const dbToGain = db => Math.pow(10, db / 20);

const h = (tag, props = {}, ...kids) => {
    const e = document.createElement(tag);
    for (const [k, v] of Object.entries(props)) {
        if (k === "style") e.style.cssText = v;
        else if (k === "class") e.className = v;
        else if (k.startsWith("on")) e.addEventListener(k.slice(2).toLowerCase(), v);
        else e[k] = v;
    }
    kids.flat().forEach(c => { if (c != null) e.append(c); });
    return e;
};

module.exports = class MicEQ {
    constructor() {
        this.S = { ...DEFAULTS, eq: zeros() };
        this.chains = new Set();
        this.ctx = null;
        this.origGUM = null;
        this.ui = { rows: {}, eq: [] };
        this.monitor = false;
        this.testStream = null;
        this.raf = null;
        this.gh = null;
        this.drag = -1;
        this.stopped = true;
    }

    /* ---------- настройки ---------- */
    load() {
        let d;
        try { d = BdApi.Data ? BdApi.Data.load(NAME, "settings") : BdApi.loadData(NAME, "settings"); } catch (e) { }
        this.S = Object.assign({}, DEFAULTS, d || {});
        this.S.bits = 16; this.S.down = 1; this.S.drive = 0;
        delete this.S.aiInput; delete this.S.aiOutput; delete this.S.rvcPort;
        if(this.S.mode==="ai")this.S.mode="clean";
        this.S.eq = Array.isArray(this.S.eq) && this.S.eq.length === 10 ? this.S.eq.map(Number) : zeros();
    }
    save() {
        try { BdApi.Data ? BdApi.Data.save(NAME, "settings", this.S) : BdApi.saveData(NAME, "settings", this.S); } catch (e) { }
    }

    /* ---------- жизненный цикл ---------- */
    start() {
        this.stopped = false;
        this.load();
        this.origGUM = navigator.mediaDevices.getUserMedia;
        this.toast("MicEQ Voice Studio: запусти мост в настройках.");
    }

    stop() {
        this.stopped = true;

        this.stopTest();
        this.stopBridge();
        this.disposeLocalModel();
        this.chains.forEach(c => { c.forceDry = true; this.apply(c); });
        if (this.raf) cancelAnimationFrame(this.raf);
        this.raf = null;
    }

    toast(msg, type = "info") {
        try { BdApi.UI ? BdApi.UI.showToast(msg, { type }) : BdApi.showToast(msg, { type }); } catch (e) { console.log("[MicEQ]", msg); }
    }

    /* ---------- перехват микрофона ---------- */
    async hook(md, c) {
        if (!this.stopped && c && c.audio) {
            const a = typeof c.audio === "object" ? c.audio : {};
            c = { ...c, audio: { ...a, noiseSuppression: this.S.ns === "browser", echoCancellation: !!this.S.ec, autoGainControl: false } };
        }
        const stream = await this.origGUM.call(md, c);
        try {
            if (this.stopped || !c || !c.audio || !stream.getAudioTracks().length) return stream;
            return this.wrap(stream);
        } catch (e) {
            console.error("[MicEQ] ошибка обработки, отдаю оригинал", e);
            return stream;
        }
    }

    getCtx() {
        if (!this.ctx || this.ctx.state === "closed") this.ctx = new (window.AudioContext || window.webkitAudioContext)({ latencyHint: "interactive" });
        if (this.ctx.state === "suspended") this.ctx.resume().catch(() => { });
        return this.ctx;
    }

    wrap(stream) {
        const ctx = this.getCtx();
        const self = this;
        const src = ctx.createMediaStreamSource(new MediaStream(stream.getAudioTracks()));

        const pre = ctx.createGain();
        const hp = ctx.createBiquadFilter(); hp.type = "highpass"; hp.Q.value = 0.707;
        const lp = ctx.createBiquadFilter(); lp.type = "lowpass"; lp.Q.value = 0.707;
        const eq = BANDS.map(f => {
            const b = ctx.createBiquadFilter();
            b.type = "peaking"; b.frequency.value = f; b.Q.value = 1.1;
            return b;
        });
        const comp = ctx.createDynamicsCompressor();
        comp.knee.value = 6; comp.attack.value = 0.003; comp.release.value = 0.15;

        // bitcrusher + гейт
        const localAI = this.S.mode === "ai";
        if(localAI&&!this.aiReady)throw new Error("Сначала импортируйте и проверьте RVC-модель");
        const crush = localAI ? this.makeLocalAudioProcessor(ctx) : ctx.createScriptProcessor(1024, 1, 1);
        crush.channelCount = 1; crush.channelCountMode = "explicit";
        // Dual delay heads with Hann crossfade, continuous ring buffer.
        // Changes pitch without changing the average duration of the stream.
        const ring = new Float32Array(16384);
        const size = ring.length, span = Math.round(ctx.sampleRate * 0.045);
        let write = 0, phase = 0, ratio = 1, env = 0, gg = 1;
        const read = delay => {
            const p = (write - delay + size) % size;
            const i = Math.floor(p), t = p - i;
            return ring[i] * (1-t) + ring[(i+1)%size]*t;
        };
        if(!localAI) crush.onaudioprocess = e => {
            const S = self.S, inp = e.inputBuffer.getChannelData(0), out = e.outputBuffer.getChannelData(0);
            const target = S.mode === "voice" && S.enabled ? Math.pow(2, clamp(Number(S.pitch)||0,-12,12)/12) : 1;
            for(let i=0;i<inp.length;i++){
                const x = inp[i]; ring[write]=x; ratio += (target-ratio)*0.002;
                phase = (phase + (1-ratio)/span + 1) % 1;
                const p2=(phase+0.5)%1, w=0.5-0.5*Math.cos(2*Math.PI*phase);
                const shifted=read(64+phase*span)*w+read(64+p2*span)*(1-w);
                const blend=clamp(Math.abs(ratio-1)*100,0,1);
                env=Math.max(Math.abs(x),env*0.9995);
                gg += ((S.gate<=-90 || env>dbToGain(S.gate)?1:0)-gg)*0.01;
                out[i]=(x*(1-blend)+shifted*blend)*gg;
                write=(write+1)%size;
            }
        };

        const shaper = ctx.createWaveShaper(); shaper.oversample = "none";
        const outGain = ctx.createGain();
        const limiter = ctx.createDynamicsCompressor();
        limiter.threshold.value = -2; limiter.knee.value = 0; limiter.ratio.value = 20;
        limiter.attack.value = 0.001; limiter.release.value = 0.05;

        const safety = ctx.createWaveShaper(); safety.oversample = "none";
        const wet = ctx.createGain(), dry = ctx.createGain(), mix = ctx.createGain();
        const mon = ctx.createGain(); mon.gain.value = 0;
        const an = ctx.createAnalyser(); an.fftSize = 2048; an.smoothingTimeConstant = 0.8;
        const dest = ctx.createMediaStreamDestination();

        // цепочка: src → pre → hp → lp → EQ → comp → crush → shaper → out → limiter → wet → mix → dest
        let node = src;
        [pre, hp, lp, ...eq, comp, crush, shaper, outGain, limiter, safety].forEach(n => { node.connect(n); node = n; });
        safety.connect(wet); wet.connect(mix);
        src.connect(dry); dry.connect(mix);
        mix.connect(dest);
        safety.connect(an);
        safety.connect(mon); mon.connect(ctx.destination);

        const chain = { localAI, src, pre, hp, lp, eq, comp, shaper, outGain, limiter, safety, wet, dry, mon, an, crush, mix, lastDrive: null, lastCeil: null, forceDry: false };
        this.chains.add(chain);
        this.apply(chain);

        const track = dest.stream.getAudioTracks()[0];
        const origStop = track.stop.bind(track);
        track.stop = () => {
            origStop();
            stream.getTracks().forEach(t => { try { t.stop(); } catch (e) { } });
            this.teardown(chain);
        };
        stream.getAudioTracks()[0].addEventListener("ended", () => this.teardown(chain));

        return new MediaStream([track, ...stream.getVideoTracks()]);
    }

    teardown(chain) {
        if (!this.chains.has(chain)) return;
        this.chains.delete(chain);
        try {
            chain.crush.closeLocal?.();
            chain.crush.onaudioprocess = null;
            [chain.src, chain.pre, chain.hp, chain.lp, ...chain.eq, chain.comp, chain.crush, chain.shaper, chain.outGain, chain.limiter, chain.safety, chain.wet, chain.dry, chain.mix, chain.mon, chain.an]
                .forEach(n => { try { n.disconnect(); } catch (e) { } });
        } catch (e) { }
    }

    makeCurve(d) {
        const k = 1 + d * 2.5, n = 4096, c = new Float32Array(n), norm = Math.tanh(k);
        for (let i = 0; i < n; i++) { const x = (i / (n - 1)) * 2 - 1; c[i] = Math.tanh(x * k) / norm; }
        return c;
    }

    apply(chain) {
        const S = this.S, t = this.ctx.currentTime, tc = 0.01;
        const on = S.enabled && !chain.forceDry;
        chain.pre.gain.setTargetAtTime(dbToGain(S.preamp), t, tc);
        chain.hp.frequency.setTargetAtTime(S.hp, t, tc);
        chain.lp.frequency.setTargetAtTime(S.lp, t, tc);
        chain.eq.forEach((b, i) => b.gain.setTargetAtTime((S.eqEnabled ? S.eq[i] : 0) + (S.mode === "voice" ? (i>=2 && i<=4 ? Number(S.warmth)||0 : i>=6 && i<=8 ? Number(S.presence)||0 : 0) : 0), t, tc));
        chain.comp.threshold.setTargetAtTime(S.compRatio <= 1 ? 0 : S.compThresh, t, tc);
        chain.comp.ratio.setTargetAtTime(Math.max(1, S.compRatio), t, tc);
        chain.outGain.gain.setTargetAtTime(dbToGain(S.out), t, tc);
        chain.wet.gain.setTargetAtTime(on ? 1 : 0, t, tc);
        chain.dry.gain.setTargetAtTime(on || chain.localAI ? 0 : 1, t, tc);
        chain.mon.gain.setTargetAtTime(this.monitor ? S.monVol : 0, t, tc);
        chain.limiter.threshold.setTargetAtTime(S.ceiling - 3, t, tc);
        if (chain.lastCeil !== S.ceiling) {
            const c = dbToGain(S.ceiling), n = 4096, cv = new Float32Array(n);
            for (let i = 0; i < n; i++) cv[i] = clamp((i / (n - 1)) * 2 - 1, -c, c);
            chain.safety.curve = cv;
            chain.lastCeil = S.ceiling;
        }
        if (chain.lastDrive !== S.drive) {
            chain.shaper.curve = S.drive > 0 ? this.makeCurve(S.drive) : null;
            chain.lastDrive = S.drive;
        }
    }

    updateAll() {
        this.save();
        if (this.ctx) this.chains.forEach(c => this.apply(c));
    }

    /* ---------- тест / мониторинг ---------- */
    async startTest() {
        if(this.S.mode==="ai"&&!this.aiReady){this.toast("Сначала импортируйте модель RVC","error");return;}
        try {
            this.monitor = true;
            if (this.bridge) { this.updateAll(); this.syncUI(); return; }
            const raw = await this.origGUM.call(navigator.mediaDevices,{audio:{echoCancellation:!!this.S.ec,noiseSuppression:this.S.ns==="browser",autoGainControl:false,...(this.S.bridgeIn?{deviceId:{exact:this.S.bridgeIn}}:{})}});
            try{if(this.stopped)throw new Error("Плагин остановлен");this.testStream=this.wrap(raw);}catch(e){raw.getTracks().forEach(t=>t.stop());throw e;}
            this.updateAll();
            this.toast("Тест: слышишь себя. Надень наушники, иначе будет эхо!", "warning");
        } catch (e) {
            this.monitor = false;
            this.toast("Не удалось открыть микрофон: " + e.message, "error");
        }
        this.syncUI();
    }
    stopTest() {
        this.monitor = false;
        if (this.testStream) { this.testStream.getTracks().forEach(t => t.stop()); this.testStream = null; }
        if (this.ctx) this.chains.forEach(c => this.apply(c));
        this.syncUI();
    }

    /* ---------- мост в виртуальный кабель ---------- */
    async startBridge() {
        if (this.bridge || this.startingBridge) return;
        const S = this.S;
        if (!S.bridgeOut) { this.toast("Выбери виртуальный кабель (CABLE Input) в списке «Вывод».", "error"); return; }
        this.startingBridge = true;
        let raw, wrapped, el;
        try {
            const a = { noiseSuppression: S.ns === "browser", echoCancellation: !!S.ec, autoGainControl: false, channelCount: 1 };
            const input = S.bridgeIn;
            if (S.mode === "ai" && !this.aiReady) throw new Error("Сначала импортируйте локальную модель RVC.");
            if (input) a.deviceId = { exact: input };
            raw = await this.origGUM.call(navigator.mediaDevices, { audio: a });
            wrapped = this.wrap(raw);
            el = new Audio();
            el.srcObject = wrapped;
            if (typeof el.setSinkId !== "function") throw new Error("setSinkId не поддерживается этим клиентом");
            await el.setSinkId(S.bridgeOut);
            await el.play();
            if(this.stopped) throw new Error("Плагин остановлен");
            this.bridge = { wrapped, el };
            this.toast("Мост запущен. В Discord выбери вход «CABLE Output».", "success");
        } catch (e) {
            console.error("[MicEQ] мост", e);
            this.toast("Мост не запустился: " + e.message, "error");
            if(el){el.pause();el.srcObject=null;}
            (wrapped || raw)?.getTracks().forEach(t=>t.stop());
            this.bridge = null;
        } finally { this.startingBridge=false; }
        this.syncUI();
    }
    stopBridge() {
        if (!this.bridge) return;
        try { this.bridge.el.pause(); this.bridge.el.srcObject = null; } catch (e) { }
        try { this.bridge.wrapped.getAudioTracks().forEach(t => t.stop()); } catch (e) { }
        this.bridge = null;
        this.syncUI();
    }

    /* ---------- пресеты ---------- */
    applyPreset(p) {
        if(this.S.mode==="ai" || p.mode==="ai"){this.stopBridge();this.stopTest();}
        const keep = { enabled: this.S.enabled, bridgeIn:this.S.bridgeIn, bridgeOut:this.S.bridgeOut, aiBlockMs:this.S.aiBlockMs, aiTone:this.S.aiTone, ns:this.S.ns, ec:this.S.ec, ceiling:this.S.ceiling };
        this.S = Object.assign({}, DEFAULTS, p, keep);
        this.S.eq = (p.eq || zeros()).slice();
        this.updateAll();
        this.syncUI();
    }

    /* ---------- интерфейс ---------- */
    fmt(def, v) {
        if (def.off && def.off(v)) return "выкл";
        return v + def.unit;
    }

    syncUI() {
        const S = this.S;
        if(this.ui.mode)this.ui.mode.value=S.mode;
        SLIDERS.forEach(d => {
            const r = this.ui.rows[d.key];
            if (!r) return;
            r.input.value = S[d.key];
            r.val.textContent = this.fmt(d, S[d.key]);
        });
        for(const key of ["pitch","warmth","presence"]){const r=this.ui.rows[key];if(r){r.input.value=S[key];r.val.textContent=String(S[key]);}}
        this.ui.eq.forEach((e, i) => { e.input.value = S.eq[i]; e.val.textContent = S.eq[i].toFixed(1); });
        if (this.ui.power) {
            this.ui.power.textContent = S.enabled ? "● Обработка ВКЛ" : "○ Обработка ВЫКЛ (оригинал)";
            this.ui.power.style.background = S.enabled ? "#3ba55d" : "#747f8d";
        }
        if (this.ui.bridgeBtn) this.ui.bridgeBtn.textContent = this.bridge ? "⏹ Остановить мост" : "▶ Запустить мост";
        if (this.ui.nsSel) this.ui.nsSel.value = S.ns;
        if (this.ui.test) this.ui.test.textContent = this.monitor ? "⏹ Остановить тест" : "🎧 Тест (слышать себя)";
    }



    // The build embeds a worker, ONNX Runtime WASM and the safe JS checkpoint
    // converter. Neither microphone samples nor model files leave the renderer.
    localStatus(text) {
        this.aiStatus = text;
        if (this.ui.aiStatus) this.ui.aiStatus.textContent = text;
    }

    async loadLocalModel(model, encoder, sampleRate) {
        if (this.aiLoading) throw new Error("Загрузка уже выполняется");
        if (!model || !/\.(pth|onnx)$/i.test(model.name) || !model.size) throw new Error("Выберите .pth или .onnx модели RVC v2 (F0)");
        if (!encoder || !/\.onnx$/i.test(encoder.name) || !encoder.size) throw new Error("Выберите ContentVec ONNX 768");
        if (model.size > 300*1024*1024 || encoder.size > 650*1024*1024) throw new Error("Файл слишком большой");
        if (typeof MIC_EQ_LOCAL_WORKER !== "string") throw new Error("Это исходная сборка без RVC. Нужен собранный MicEQ.plugin.js из Local RVC build.");
        this.stopBridge(); this.stopTest(); this.disposeLocalModel();
        this.aiLoading = true;
        const token = (this.aiGeneration || 0) + 1;
        this.aiGeneration = token;
        try {
            const url = URL.createObjectURL(new Blob([MIC_EQ_LOCAL_WORKER],{type:"text/javascript"}));
            try { this.aiWorker = new Worker(url); } finally { URL.revokeObjectURL(url); }
            const worker = this.aiWorker;
            const promise = new Promise((resolve,reject)=>{
                this.aiLoadReject = reject;
                this.aiLoadTimer=setTimeout(()=>reject(new Error("Инициализация превысила 5 минут")),300000);
                worker.onmessage = e => {
                    if(token!==this.aiGeneration)return;
                    const m=e.data;
                    if(m.kind==="status")this.localStatus(m.message);
                    else if(m.kind==="ready"){this.aiReady=true;this.localStatus("Модель готова · "+m.sampleRate+" Гц · тест "+Math.round(m.ms)+" мс");resolve(m);}
                    else if(m.kind==="error"){if(!this.aiReady)reject(new Error(m.message));else{this.localStatus("RVC: "+m.message);this.stopBridge();this.stopTest();this.disposeLocalModel();}}
                    else if(m.kind==="audio"){const cb=this.aiPending;if(cb && m.id===cb.id){this.aiPending=null;clearTimeout(cb.timer);cb.resolve(m);}}
                };
                worker.onerror=e=>{const message=e.message||"Worker/WASM заблокирован клиентом";if(!this.aiReady)reject(new Error(message));else{this.localStatus(message);this.stopBridge();this.stopTest();this.disposeLocalModel();}};
                worker.postMessage({kind:"load",model,encoder,sampleRate});
            });
            await promise;
            if(this.stopped || token!==this.aiGeneration)throw new Error("Загрузка отменена");
            this.aiName=model.name;
        }catch(e){this.disposeLocalModel();throw e;}
        finally {clearTimeout(this.aiLoadTimer);this.aiLoadReject=null;this.aiLoading=false;}
    }

    disposeLocalModel() {
        this.aiGeneration=(this.aiGeneration||0)+1;
        if(this.aiLoadReject){this.aiLoadReject(new Error("Загрузка отменена"));this.aiLoadReject=null;}
        clearTimeout(this.aiLoadTimer);
        if(this.aiPending){clearTimeout(this.aiPending.timer);this.aiPending.reject(new Error("RVC остановлен"));this.aiPending=null;}
        if(this.aiWorker){this.aiWorker.terminate();this.aiWorker=null;}
        this.aiReady=false;
    }

    localInfer(pcm, sampleRate) {
        if(!this.aiReady||!this.aiWorker)return Promise.reject(new Error("Модель не загружена"));
        if(this.aiPending)return Promise.reject(new Error("Предыдущий блок ещё обрабатывается"));
        return new Promise((resolve,reject)=>{
            const id=(this.aiSequence||0)+1;this.aiSequence=id;
            const timer=setTimeout(()=>{if(this.aiPending?.id===id){this.aiPending=null;reject(new Error("RVC не ответил за 15 секунд"));}},15000);
            this.aiPending={id,timer,resolve,reject};
            try{this.aiWorker.postMessage({kind:"infer",id,pcm,sampleRate,tone:clamp(Number(this.S.aiTone)||0,-24,24)},[pcm.buffer]);}
            catch(e){clearTimeout(timer);this.aiPending=null;reject(e);}
        });
    }

    makeLocalAudioProcessor(ctx) {
        // Bounded live queue, no raw microphone fallback in AI mode.
        const proc=ctx.createScriptProcessor(1024,1,1);
        const block=Math.round(ctx.sampleRate*clamp(Number(this.S.aiBlockMs)||1000,500,2000)/1000);
        const overlap=Math.round(ctx.sampleRate*0.02);
        let input=new Float32Array(block), pos=0, busy=false, closed=false;
        let output=[], off=0, drops=0, previous=null;
        const owner=this;
        const sample=(a,i)=>{const j=Math.min(a.length-1,Math.floor(i)),k=Math.min(a.length-1,j+1);return a[j]+(a[k]-a[j])*(i-j);};
        const submit=()=>{
            const pcm=input;input=new Float32Array(block);pos=0;
            if(busy){drops++;return;}
            busy=true;
            owner.localInfer(pcm,ctx.sampleRate).then(m=>{
                if(closed)return;
                const src=m.pcm instanceof Float32Array?m.pcm:new Float32Array(m.pcm);
                if(!src.length || !Number.isFinite(m.sampleRate))throw new Error("Пустой результат RVC");
                const n=block, a=new Float32Array(n);
                for(let i=0;i<n;i++)a[i]=clamp(sample(src,i*(src.length-1)/Math.max(1,n-1)),-1,1)||0;
                // Fade the block edges. Silence on underrun is preferable to
                // broadcasting the unconverted microphone.
                for(let i=0;i<overlap;i++){const w=0.5-0.5*Math.cos(Math.PI*i/overlap);a[i]*=w;a[n-1-i]*=w;}
                if(output.length>=2){output=[];off=0;drops++;}
                output.push(a);
                owner.localStatus("RVC: "+Math.round(m.ms)+" мс / блок "+Math.round(block/ctx.sampleRate*1000)+" мс · пропущено "+drops+(m.ms>block/ctx.sampleRate*1000?" · CPU не успевает":""));
            }).catch(e=>{if(!closed){owner.localStatus("RVC: "+e.message);owner.stopBridge();owner.stopTest();owner.disposeLocalModel();}}).finally(()=>{busy=false;});
        };
        proc.onaudioprocess=e=>{
            const x=e.inputBuffer.getChannelData(0), y=e.outputBuffer.getChannelData(0);
            for(let i=0;i<x.length;i++){
                input[pos++]=x[i];if(pos===block)submit();
                if(output.length){y[i]=output[0][off++];if(off===output[0].length){output.shift();off=0;}}
                else y[i]=0;
            }
        };
        proc.closeLocal=()=>{closed=true;proc.onaudioprocess=null;output=[];};
        return proc;
    }

    localPanel(h) {
        const status=h("p",{role:"status"},this.aiStatus||"Модель не загружена");
        this.ui.aiStatus=status;
        const model=h("input",{type:"file",accept:".pth,.onnx"});
        const encoder=h("input",{type:"file",accept:".onnx"});
        const sr=h("select",{},[32000,40000,48000].map(v=>h("option",{value:String(v)},String(v)+" Hz")));
        sr.value="40000";
        const trust=h("input",{type:"checkbox",checked:false});
        const tone=h("input",{type:"range",min:-24,max:24,step:1,value:this.S.aiTone,onInput:e=>{this.S.aiTone=+e.target.value;this.save();toneValue.textContent=e.target.value+" st";}});
        const toneValue=h("span",{class:"v"},this.S.aiTone+" st");
        const block=h("select",{onChange:e=>{this.stopBridge();this.stopTest();this.S.aiBlockMs=+e.target.value;this.save();}},[500,1000,1500,2000].map(v=>h("option",{value:String(v)},v+" ms")));
        block.value=String(this.S.aiBlockMs);
        const load=h("button",{class:"btn",onClick:async()=>{
            if(!trust.checked){this.localStatus("Подтвердите доверие к модели");return;}
            load.disabled=true;
            try{await this.loadLocalModel(model.files[0],encoder.files[0],+sr.value);}
            catch(e){this.localStatus("Ошибка: "+e.message);}
            finally{load.disabled=false;}
        }},"Импортировать и проверить модель");
        return h("div",{class:"studio-card"},
            h("h3",{},"AI Voice Models · локальный RVC v2"),
            h("p",{},typeof MIC_EQ_LOCAL_WORKER==="string"?"Движок встроен в сборку. Модели и звук остаются в Discord.":"Исходный JS: обычный DSP доступен, для AI нужна собранная версия Local RVC build."),
            h("p",{},"Экспериментальный режим CPU/WASM. Поддерживаются RVC v2 F0 .pth и совместимые ONNX; .index пока не используется."),
            h("div",{class:"srow"},h("span",{},"Голосовая модель"),model,h("span",{})),
            h("div",{class:"srow"},h("span",{},"ContentVec 768"),encoder,h("span",{})),
            h("a",{href:"https://huggingface.co/ozada/onnx_rvc/blob/main/vec-768-layer-12.onnx",target:"_blank",rel:"noopener noreferrer"},"Скачать ContentVec (378 МБ)"),
            h("div",{class:"srow"},h("span",{},"Частота ONNX (для .pth автоматически)"),sr,h("span",{})),
            h("label",{},trust," Использую доверенную модель, на которую имею разрешение"),
            h("div",{style:"margin:10px 0"},load,h("button",{class:"btn alt",onClick:()=>{this.stopBridge();this.stopTest();this.disposeLocalModel();this.localStatus("Модель выгружена");}},"Выгрузить")),
            h("div",{class:"srow"},h("span",{},"Тон AI"),tone,toneValue),
            h("div",{class:"srow"},h("span",{},"Размер блока (задержка)"),block,h("span",{})),
            status,h("p",{},"После успешного теста выберите «AI / локальный RVC» и запустите обычный мост. Нужен только один VB-CABLE. Модели выбираются заново после перезапуска.")
        );
    }

    getSettingsPanel() {
        this.ui = { rows: {}, eq: [] };
        const css = `
        .meq{color:var(--text-normal);font-family:var(--font-primary);}
        .meq h3{margin:14px 0 8px;color:var(--header-primary);font-size:15px;}
        .meq .btn{background:var(--brand-experiment,#5865f2);color:#fff;border:0;border-radius:4px;padding:7px 11px;cursor:pointer;font-size:13px;}
        .meq .btn:hover{filter:brightness(1.15);}
        .meq .btn.alt{background:var(--background-modifier-selected,#4f545c);}
        .meq .presets{display:grid;grid-template-columns:repeat(auto-fill,minmax(190px,1fr));gap:6px;}
        .meq canvas{width:100%;border-radius:6px;background:#0e0f12;cursor:crosshair;touch-action:none;}
        .meq .eqrow{display:flex;gap:4px;justify-content:space-between;background:var(--background-secondary);padding:10px 6px;border-radius:6px;}
        .meq .band{display:flex;flex-direction:column;align-items:center;flex:1;font-size:11px;gap:4px;}
        .meq .band input{writing-mode:vertical-lr;direction:rtl;height:130px;width:22px;}
        .meq .srow{display:grid;grid-template-columns:200px 1fr 80px;gap:10px;align-items:center;padding:4px 0;font-size:13px;}
        .meq .srow input{width:100%;}
        .meq .srow span.v{text-align:right;color:var(--text-muted);font-variant-numeric:tabular-nums;}
        .meq .warn{background:#faa61a22;border-left:3px solid #faa61a;padding:8px 10px;border-radius:4px;font-size:12px;margin:8px 0;}
        `;

        const power = h("button", { class: "btn", onClick: () => { this.S.enabled = !this.S.enabled; this.updateAll(); this.syncUI(); } });
        const test = h("button", { class: "btn alt", onClick: () => (this.monitor ? this.stopTest() : this.startTest()) });
        this.ui.power = power; this.ui.test = test;

        const canvas = h("canvas", { width: 900, height: 300 });
        this.ui.cv = canvas;
        this.bindCanvas(canvas);

        const eqRow = h("div", { class: "eqrow" }, BANDS.map((f, i) => {
            const val = h("span", {});
            const input = h("input", {
                type: "range", min: -24, max: 24, step: 0.5, value: 0,
                onInput: e => { this.S.eq[i] = +e.target.value; val.textContent = this.S.eq[i].toFixed(1); this.updateAll(); }
            });
            this.ui.eq.push({ input, val });
            return h("div", { class: "band" }, val, input, h("b", {}, BAND_LABELS[i]));
        }));

        const rows = SLIDERS.map(d => {
            const val = h("span", { class: "v" });
            const input = h("input", {
                type: "range", min: d.min, max: d.max, step: d.step,
                onInput: e => { this.S[d.key] = +e.target.value; val.textContent = this.fmt(d, this.S[d.key]); this.updateAll(); }
            });
            this.ui.rows[d.key] = { input, val };
            return h("div", { class: "srow" }, h("span", {}, d.label), input, val);
        });

        const presets = h("div", { class: "presets" }, PRESETS.map(([n, p]) =>
            h("button", { class: "btn", onClick: () => this.applyPreset(p) }, n)));

        const mkSel = on => h("select", { style: "background:var(--background-tertiary);color:var(--text-normal);border:0;border-radius:4px;padding:6px;min-width:240px;max-width:100%;", onChange: e => on(e.target.value) });
        const nsSel = mkSel(v => { this.S.ns = v; this.save(); this.toast("Шумоподавление применится при следующем запуске моста / входе в канал."); });
        [["off", "Выкл (чистый звук, лучше для эффектов)"], ["browser", "Браузерное (WebRTC) — убирает фоновый шум"]].forEach(([v, l]) => nsSel.append(h("option", { value: v }, l)));
        this.ui.nsSel = nsSel;
        const ecBox = h("input", { type: "checkbox", checked: !!this.S.ec, onChange: e => { this.S.ec = e.target.checked; this.save(); } });

        const inSel = mkSel(v => { this.stopBridge();this.stopTest();this.S.bridgeIn = v; this.save(); });
        const outSel = mkSel(v => { this.stopBridge();this.S.bridgeOut = v; this.save(); });
        const fill = (sel, list, cur, key, auto) => {
            sel.innerHTML = "";
            sel.append(h("option", { value: "" }, key === "bridgeIn" ? "— микрофон по умолчанию —" : "— выбери устройство —"));
            list.forEach(d => sel.append(h("option", { value: d.deviceId }, d.label || d.kind)));
            if (!cur && auto) { const m = list.find(d => auto.test(d.label)); if (m) { cur = m.deviceId; this.S[key] = cur; this.save(); } }
            sel.value = cur || "";
        };
        const refresh = async () => {
            try {
                const devs = await navigator.mediaDevices.enumerateDevices();
                fill(inSel, devs.filter(d => d.kind === "audioinput" && !/cable/i.test(d.label)), this.S.bridgeIn, "bridgeIn");
                fill(outSel, devs.filter(d => d.kind === "audiooutput"), this.S.bridgeOut, "bridgeOut", /cable input/i);
            } catch (e) { }
        };
        refresh();
        const bridgeBtn = h("button", { class: "btn", onClick: () => (this.bridge ? this.stopBridge() : this.startBridge()) });
        this.ui.bridgeBtn = bridgeBtn;

        const nsBlock = h("div", {},
            h("div", { class: "srow" }, h("span", {}, "Шумоподавление"), nsSel, h("span", {})),
            h("div", { class: "srow" }, h("span", {}, "Эхоподавление"), h("label", {}, ecBox, " включить"), h("span", {})),
            h("div", { style: "font-size:11px;color:var(--text-muted);" }, "В самом Discord (Голос и видео) поставь шумоподавление «Нет», эхо и AGC выключи, иначе он сам будет глушить эффекты."));

        const bridgeBlock = h("div", {},
            h("div", { class: "warn" }, "Мост нужен, потому что настольный Discord берёт микрофон нативным движком, до которого плагин не достаёт. Один раз поставь бесплатный драйвер VB-CABLE (vb-audio.com/Cable). Плагин обрабатывает микрофон и отправляет звук в «CABLE Input», а в Discord → Голос и видео → Устройство ввода выбери «CABLE Output». Звук вывода Discord НЕ ставь на кабель."),
            h("div", { class: "srow" }, h("span", {}, "Микрофон (вход)"), inSel, h("span", {})),
            h("div", { class: "srow" }, h("span", {}, "Вывод (CABLE Input)"), outSel, h("span", {})),
            h("div", { style: "display:flex;gap:8px;margin-top:6px;" }, bridgeBtn,
                h("button", { class: "btn alt", onClick: refresh }, "↻ Обновить список")));

        const voiceSlider = (key,label,min,max) => {
            const val=h("span",{class:"v"},String(this.S[key]));
            const input=h("input",{type:"range",min,max,step:0.5,value:this.S[key],onInput:e=>{this.S[key]=+e.target.value;val.textContent=e.target.value;this.updateAll();}});
            this.ui.rows[key]={input,val};
            return h("div",{class:"srow"},h("span",{},label),input,val);
        };
        const mode = mkSel(v=>{ this.stopBridge(); this.stopTest(); this.S.mode=v; this.updateAll(); });
        [["clean","Чистый голос"],["voice","Изменение голоса"],["ai","AI / локальный RVC"]].forEach(([v,l])=>mode.append(h("option",{value:v},l)));
        mode.value=this.S.mode; this.ui.mode=mode;
        const aiBlock = this.localPanel(h);
        const eqToggle=h("input",{type:"checkbox",checked:this.S.eqEnabled,onChange:e=>{this.S.eqEnabled=e.target.checked;this.updateAll();}});
        const root = h("div", { class: "meq" },
            h("style", {}, css + `.meq{background:linear-gradient(145deg,#171724,#101019);padding:18px;border-radius:20px;color:#eae7ff}.meq h3{color:#eae7ff;font-size:17px}.meq .studio-card,.meq details{background:#242335;border:1px solid #38334b;border-radius:14px;padding:14px;margin:12px 0}.meq .btn{border-radius:10px;background:#6751cb;transition:transform .18s,filter .18s}.meq .btn:hover{transform:translateY(-2px)}.meq input[type=range]{accent-color:#a78bfa}.meq summary{cursor:pointer;font-weight:600}.meq a{color:#bbaaff}.meq .srow{grid-template-columns:minmax(110px,1fr) minmax(90px,1fr) 64px}.meq select{min-width:0!important;width:100%}.meq .hero{font-size:25px;font-weight:700;letter-spacing:-.7px;margin-bottom:12px}.meq p{font-size:13px;line-height:1.55}.meq .btn:focus-visible{outline:2px solid #fff}@media(prefers-reduced-motion:reduce){.meq *{transition:none!important}}`),
            h("div",{class:"hero"},"MicEQ / Voice Studio"),
            h("div", { style: "display:flex;gap:8px;flex-wrap:wrap;" },
                power, test,
                h("button", { class: "btn alt", onClick: () => this.applyPreset({}) }, "↺ Сброс")),
            h("div",{class:"studio-card"},h("h3",{},"Режим обработки"),mode,voiceSlider("pitch","Высота тона (полутона)",-12,12),voiceSlider("warmth","Теплота тембра",-8,8),voiceSlider("presence","Яркость тембра",-8,8)),
            aiBlock,
            h("h3", {}, "Пресеты"), presets,
            h("details",{},h("summary",{},"Дополнительно / эквалайзер"),h("label",{},eqToggle," Включить EQ"),canvas,eqRow),
            h("h3", {}, "Обработка"), rows,
            h("h3", {}, "Шумоподавление"), nsBlock,
            h("h3", {}, "🔌 Мост в Discord (виртуальный кабель)"), bridgeBlock
        );

        this.syncUI();
        if (this.raf) cancelAnimationFrame(this.raf);
        this.raf = requestAnimationFrame(() => this.draw());
        return root;
    }

    bindCanvas(cv) {
        const fx = (f, W) => (Math.log(f / 20) / Math.log(1000)) * W;
        const pos = e => {
            const r = cv.getBoundingClientRect();
            return { x: ((e.clientX - r.left) / r.width) * cv.width, y: ((e.clientY - r.top) / r.height) * cv.height };
        };
        cv.addEventListener("pointerdown", e => {
            const p = pos(e);
            let best = 0, bd = 1e9;
            BANDS.forEach((f, i) => { const d = Math.abs(fx(f, cv.width) - p.x); if (d < bd) { bd = d; best = i; } });
            this.drag = best;
            cv.setPointerCapture(e.pointerId);
            this.moveBand(cv, p);
        });
        cv.addEventListener("pointermove", e => { if (this.drag >= 0) this.moveBand(cv, pos(e)); });
        cv.addEventListener("pointerup", () => { this.drag = -1; });
        cv.addEventListener("dblclick", e => {
            const p = pos(e);
            let best = 0, bd = 1e9;
            BANDS.forEach((f, i) => { const d = Math.abs(fx(f, cv.width) - p.x); if (d < bd) { bd = d; best = i; } });
            this.S.eq[best] = 0; this.updateAll(); this.syncUI();
        });
    }

    moveBand(cv, p) {
        const H = cv.height;
        const db = clamp(Math.round(((H / 2 - p.y) / (H / 2)) * 24 * 2) / 2, -24, 24);
        this.S.eq[this.drag] = db;
        this.updateAll();
        this.syncUI();
    }

    ghost() {
        const ctx = this.getCtx();
        if (!this.gh) {
            const mk = (type, f) => { const b = ctx.createBiquadFilter(); b.type = type; b.frequency.value = f; return b; };
            this.gh = { hp: mk("highpass", 80), lp: mk("lowpass", 20000), eq: BANDS.map(f => { const b = mk("peaking", f); b.Q.value = 1.1; return b; }) };
            this.gh.hp.Q.value = 0.707; this.gh.lp.Q.value = 0.707;
        }
        const g = this.gh, S = this.S;
        g.hp.frequency.value = S.hp; g.lp.frequency.value = S.lp;
        g.eq.forEach((b, i) => { b.gain.value = S.eq[i]; });
        return g;
    }

    draw() {
        const cv = this.ui.cv;
        if (!cv || !cv.isConnected) { this.raf = null; return; }
        const g2 = cv.getContext("2d"), W = cv.width, H = cv.height;
        const fx = f => (Math.log(f / 20) / Math.log(1000)) * W;
        const dy = db => H / 2 - (db / 24) * (H / 2);
        g2.clearRect(0, 0, W, H);

        // сетка
        g2.lineWidth = 1; g2.font = "11px sans-serif"; g2.fillStyle = "#8a8e94";
        g2.strokeStyle = "#ffffff14";
        [20, 50, 100, 200, 500, 1000, 2000, 5000, 10000, 20000].forEach(f => {
            const x = fx(f); g2.beginPath(); g2.moveTo(x, 0); g2.lineTo(x, H); g2.stroke();
            g2.fillText(f >= 1000 ? f / 1000 + "k" : f, x + 3, H - 4);
        });
        for (let db = -24; db <= 24; db += 12) {
            const y = dy(db); g2.strokeStyle = db === 0 ? "#ffffff40" : "#ffffff14";
            g2.beginPath(); g2.moveTo(0, y); g2.lineTo(W, y); g2.stroke();
            g2.fillText((db > 0 ? "+" : "") + db + " dB", 4, y - 3);
        }

        // живой спектр
        const ch = [...this.chains][0];
        if (ch && this.ctx) {
            const a = ch.an, data = new Float32Array(a.frequencyBinCount);
            a.getFloatFrequencyData(data);
            const sr = this.ctx.sampleRate;
            const grad = g2.createLinearGradient(0, 0, 0, H);
            grad.addColorStop(0, "#ed4245aa"); grad.addColorStop(0.5, "#faa61a77"); grad.addColorStop(1, "#5865f222");
            g2.beginPath(); g2.moveTo(0, H);
            for (let px = 0; px <= W; px += 2) {
                const f = 20 * Math.pow(1000, px / W);
                const idx = clamp(Math.round((f / (sr / 2)) * (data.length - 1)), 0, data.length - 1);
                const db = isFinite(data[idx]) ? data[idx] : -140;
                g2.lineTo(px, H - clamp((db + 110) / 90, 0, 1) * H);
            }
            g2.lineTo(W, H); g2.closePath(); g2.fillStyle = grad; g2.fill();
        }

        // АЧХ
        try {
            const gh = this.ghost(), N = 300;
            const fr = new Float32Array(N), tot = new Float32Array(N).fill(1);
            const m = new Float32Array(N), ph = new Float32Array(N);
            for (let i = 0; i < N; i++) fr[i] = 20 * Math.pow(1000, i / (N - 1));
            [gh.hp, gh.lp, ...gh.eq].forEach(f => { f.getFrequencyResponse(fr, m, ph); for (let i = 0; i < N; i++) tot[i] *= m[i]; });
            g2.beginPath();
            for (let i = 0; i < N; i++) {
                const x = fx(fr[i]), y = dy(clamp(20 * Math.log10(tot[i] || 1e-6), -24, 24));
                i ? g2.lineTo(x, y) : g2.moveTo(x, y);
            }
            g2.strokeStyle = this.S.enabled ? "#ffffff" : "#ffffff55"; g2.lineWidth = 2.5; g2.stroke();
        } catch (e) { }

        // точки полос
        BANDS.forEach((f, i) => {
            g2.beginPath(); g2.arc(fx(f), dy(this.S.eq[i]), 6, 0, Math.PI * 2);
            g2.fillStyle = this.drag === i ? "#faa61a" : "#5865f2"; g2.fill();
            g2.strokeStyle = "#fff"; g2.lineWidth = 1.5; g2.stroke();
        });

        this.raf = requestAnimationFrame(() => this.draw());
    }
};
