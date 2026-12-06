/**
 * @name MicEQ
 * @author vakovskiy
 * @authorId 0
 * @description Voice Studio: чистый голос, высота тона, тембр, локальные AI-модели через внешний RVC-движок и виртуальный кабель.
 * @version 2.2.0
 */

const NAME = "MicEQ";
const BANDS = [31, 62, 125, 250, 500, 1000, 2000, 4000, 8000, 16000];
const BAND_LABELS = ["31", "62", "125", "250", "500", "1k", "2k", "4k", "8k", "16k"];
const zeros = () => Array(10).fill(0);

const DEFAULTS = {
    enabled: true,
    pitch: 0, warmth: 0, presence: 0, eqEnabled: false, mode: "clean",
    aiInput: "", aiOutput: "", rvcPort: 18888,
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
        const crush = ctx.createScriptProcessor(1024, 1, 1);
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
        crush.onaudioprocess = e => {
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

        const chain = { src, pre, hp, lp, eq, comp, shaper, outGain, limiter, safety, wet, dry, mon, an, crush, mix, lastDrive: null, lastCeil: null, forceDry: false };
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
        chain.dry.gain.setTargetAtTime(on ? 0 : 1, t, tc);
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
        try {
            this.monitor = true;
            if (this.bridge) { this.updateAll(); this.syncUI(); return; }
            const raw = await this.origGUM.call(navigator.mediaDevices,{audio:{echoCancellation:!!this.S.ec,noiseSuppression:this.S.ns==="browser",autoGainControl:false}});
            this.testStream = this.wrap(raw);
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
            const input = S.mode === "ai" ? S.aiInput : S.bridgeIn;
            if (S.mode === "ai" && !input) throw new Error("Выберите отдельное устройство с обработанным сигналом RVC.");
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
        const keep = { enabled: this.S.enabled, bridgeIn:this.S.bridgeIn, bridgeOut:this.S.bridgeOut, aiInput:this.S.aiInput, rvcPort:this.S.rvcPort, ns:this.S.ns, ec:this.S.ec, ceiling:this.S.ceiling };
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
        SLIDERS.forEach(d => {
            const r = this.ui.rows[d.key];
            if (!r) return;
            r.input.value = S[d.key];
            r.val.textContent = this.fmt(d, S[d.key]);
        });
        this.ui.eq.forEach((e, i) => { e.input.value = S.eq[i]; e.val.textContent = S.eq[i].toFixed(1); });
        if (this.ui.power) {
            this.ui.power.textContent = S.enabled ? "● Обработка ВКЛ" : "○ Обработка ВЫКЛ (оригинал)";
            this.ui.power.style.background = S.enabled ? "#3ba55d" : "#747f8d";
        }
        if (this.ui.bridgeBtn) this.ui.bridgeBtn.textContent = this.bridge ? "⏹ Остановить мост" : "▶ Запустить мост";
        if (this.ui.nsSel) this.ui.nsSel.value = S.ns;
        if (this.ui.test) this.ui.test.textContent = this.monitor ? "⏹ Остановить тест" : "🎧 Тест (слышать себя)";
    }


    // Only the local, user-started RVC service is contacted.

    downloadRvcSetup() {
        // Explicit user action only; the user runs the downloaded installer.
        const script = "@echo off\r\nsetlocal EnableExtensions DisableDelayedExpansion\r\ntitle MicEQ - Local RVC setup\r\nset \"BASE=%LOCALAPPDATA%\\MicEQ\\VCClient-1.5.3.18a\"\r\nset \"PIN=adba727707ec22b8cc32898a7dbcc7d8c5b33620\"\r\necho MicEQ local voice engine - VCClient 1.5.3.18a\r\necho Official w-okada archive; about 3.2 GB to download.\r\necho No administrator rights required. Allow about 12 GB free space.\r\necho The first start may download additional model files.\r\necho.\r\nchoice /C 12 /N /M \"Choose 1=NVIDIA CUDA, 2=AMD/Intel/CPU: \"\r\nif errorlevel 2 goto directml\r\nset \"EDITION=CUDA\"\r\nset \"FILE=MMVCServerSIO_win_onnxgpu-cuda_v.1.5.3.18a.zip\"\r\nset \"EXPECTED=d3b3458a3e7f9944336f446477d10a0987ca12fc97b2e6f5ab0aa75e50577ceb\"\r\ngoto configured\r\n:directml\r\nset \"EDITION=DirectML\"\r\nset \"FILE=MMVCServerSIO_win_onnxdirectML-cuda_v.1.5.3.18a.zip\"\r\nset \"EXPECTED=03ad516c98cca72b22c9e73b9a58a5325cd461da9b1061871113faa93a79c12c\"\r\n:configured\r\nset \"ROOT=%BASE%\\%EDITION%\"\r\nset \"ARCHIVE=%BASE%\\%FILE%\"\r\nset \"URL=https://huggingface.co/wok000/vcclient000/resolve/%PIN%/%FILE%\"\r\nif not exist \"%BASE%\" mkdir \"%BASE%\"\r\nif not exist \"%BASE%\" goto fail\r\nset \"LAUNCHER=\"\r\nif exist \"%ROOT%\\install.complete\" for /r \"%ROOT%\" %%F in (start_http.bat) do if exist \"%%~fF\" set \"LAUNCHER=%%~fF\"\r\nif defined LAUNCHER goto launch\r\nif exist \"%ROOT%\" (\r\n  echo Existing incomplete install: \"%ROOT%\"\r\n  echo Rename it manually before retrying. No existing files were removed.\r\n  goto fail\r\n)\r\nif exist \"%ARCHIVE%\" (\r\n  echo Checking existing archive...\r\n  call :verify\r\n  if not errorlevel 1 goto extract\r\n  echo Existing archive has an incorrect checksum. Rename or delete it and retry.\r\n  goto fail\r\n)\r\necho Downloading official archive...\r\ncurl.exe --fail --location --retry 3 --connect-timeout 30 --proto \"=https\" --proto-redir \"=https\" --output \"%ARCHIVE%.part\" \"%URL%\"\r\nif errorlevel 1 goto fail\r\nmove /y \"%ARCHIVE%.part\" \"%ARCHIVE%\" >nul\r\nif errorlevel 1 goto fail\r\ncall :verify\r\nif errorlevel 1 goto fail\r\n:extract\r\necho Extracting archive into \"%ROOT%\" ...\r\nmkdir \"%ROOT%\"\r\nif errorlevel 1 goto fail\r\ntar.exe -xf \"%ARCHIVE%\" -C \"%ROOT%\"\r\nif errorlevel 1 goto fail\r\nset \"LAUNCHER=\"\r\nfor /r \"%ROOT%\" %%F in (start_http.bat) do if exist \"%%~fF\" set \"LAUNCHER=%%~fF\"\r\nif not defined LAUNCHER goto fail\r\n> \"%ROOT%\\install.complete\" echo Verified archive SHA256: %EXPECTED%\r\necho Installation complete.\r\n:launch\r\necho Launcher: \"%LAUNCHER%\"\r\nchoice /C YN /N /M \"Start local VCClient now? [Y/N]: \"\r\nif errorlevel 2 goto done\r\nfor %%F in (\"%LAUNCHER%\") do start \"MicEQ VCClient\" /D \"%%~dpF\" cmd.exe /k call \"%%~nxF\"\r\necho Keep the VCClient window open. Do not allow public network access.\r\necho After startup, use MicEQ - AI Voice Models - Connect / Refresh.\r\necho Local health check: http://127.0.0.1:18888/info\r\n:done\r\necho To launch again, run this installer and select the same edition.\r\npause\r\nexit /b 0\r\n:verify\r\npowershell.exe -NoProfile -Command \"$ErrorActionPreference='Stop'; $hash=(Get-FileHash -LiteralPath $env:ARCHIVE -Algorithm SHA256).Hash; if($hash -ne $env:EXPECTED){Write-Host ('SHA256 mismatch: '+$hash); exit 1}; Write-Host 'SHA256 OK'; exit 0\"\r\nexit /b %errorlevel%\r\n:fail\r\necho Setup did not finish. Check the message above, disk space and network.\r\necho No security settings were changed. No unverified archive was launched.\r\npause\r\nexit /b 1\r\n";
        const url = URL.createObjectURL(new Blob([script], {type:"application/octet-stream"}));
        const link = document.createElement("a");
        link.href=url; link.download="MicEQ-Setup.cmd";
        document.body.append(link); link.click(); link.remove();
        setTimeout(()=>URL.revokeObjectURL(url),30000);
    }

    async diagnoseRvc(port) {
        port=Number(port);
        if(!Number.isInteger(port)||port<1||port>65535)throw new Error("Некорректный порт");
        const url="http://127.0.0.1:"+port+"/info";
        try {
            const info=await this.rvcInfo(port);
            return "Локальный VCClient доступен · слотов: "+info.modelSlots.length;
        } catch(e) {
            if(typeof BdApi.Net?.fetch==="function") {
                try {
                    const response=await BdApi.Net.fetch(url,{method:"GET",redirect:"error",timeout:5000,credentials:"omit"});
                    if(!response.ok) return "Локальный HTTP-сервер ответил "+response.status+"; проверьте версию VCClient.";
                    const data=await response.json();
                    if(Array.isArray(data.modelSlots))return "VCClient отвечает через BdApi.Net. Обычный fetch Discord блокируется; проверьте разрешённые origins и настройки HTTP.";
                    return "Сервер отвечает, но список слотов отсутствует. Нужен VCClient 1.x.";
                } catch(nativeError) {
                    return "Нет подтверждённого соединения: "+nativeError.message+". Запустите установщик, оставьте VCClient открытым и проверьте порт.";
                }
            }
            return "Нет подтверждённого соединения: "+e.message+". Запустите VCClient и проверьте порт.";
        }
    }

    async rvcRequest(port, path, fields, timeout = 30000) {
        port = Number(port);
        if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error("Некорректный порт RVC");
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), timeout);
        try {
            let body;
            if (fields) {
                body = new FormData();
                for (const [k,v] of Object.entries(fields)) body.append(k,v instanceof Blob ? v : String(v));
            }
            const result = await fetch("http://127.0.0.1:" + port + path, {method: fields ? "POST" : "GET", body, signal:controller.signal, redirect:"error", credentials:"omit"});
            if (!result.ok) throw new Error("RVC HTTP " + result.status);
            const data = await result.json();
            if (data && String(data.status).toUpperCase() === "ERROR") throw new Error(data.msg || "Ошибка сервера RVC");
            return data;
        } finally { clearTimeout(timer); }
    }

    async rvcInfo(port) {
        const info = await this.rvcRequest(port, "/info");
        if (!info || !Array.isArray(info.modelSlots)) throw new Error("Сервер не вернул список слотов. Нужен совместимый w-okada VCClient 1.x.");
        return info;
    }

    async rvcImport(port, model, index, report) {
        if (!model || !/\.(pth|onnx)$/i.test(model.name) || model.size <= 0) throw new Error("Выберите непустую модель .pth или .onnx");
        if (index && (!/\.index$/i.test(index.name) || index.size <= 0)) throw new Error("Выберите корректный файл .index");
        const files = [model, ...(index ? [index] : [])];
        const total = files.reduce((n,f)=>n+f.size,0);
        if (total > 1024*1024*1024) throw new Error("Лимит импорта: 1 ГБ");
        const info = await this.rvcInfo(port);
        const empty = info.modelSlots.findIndex((slot,i)=> (!slot || (!slot.voiceChangerType && !slot.modelFile && !slot.name)) && (!slot || slot.slotIndex === undefined || slot.slotIndex === -1 || slot.slotIndex === i));
        if (empty < 0) throw new Error("Нет свободного слота. Освободите слот в VCClient.");
        let uploaded = 0;
        const id = Date.now().toString(36)+"-"+Math.random().toString(36).slice(2,10);
        const descriptors = [];
        for (const [i,file] of files.entries()) {
            const suffix = file.name.split(".").pop().toLowerCase();
            const stem = file.name.slice(0,-suffix.length-1).replace(/[^a-zA-Z0-9_-]/g,"_").slice(0,70) || "voice";
            const filename = id+"-"+i+"-"+stem+"."+suffix;
            const size = 4*1024*1024;
            const count = Math.ceil(file.size/size);
            for (let j=0;j<count;j++) {
                if(this.stopped) throw new Error("Плагин остановлен");
                const chunk = file.slice(j*size, Math.min(file.size,(j+1)*size));
                const r = await this.rvcRequest(port,"/upload_file",{file:chunk,filename:filename+"_"+j},60000);
                if (!r || String(r.status).toUpperCase()!=="OK") throw new Error("Сервер не подтвердил загрузку части");
                uploaded += chunk.size;
                report("Загрузка: "+Math.floor(uploaded/total*100)+"%");
            }
            const concat = await this.rvcRequest(port,"/concat_uploaded_file",{filename,filenameChunkNum:count},120000);
            if (!concat || String(concat.status).toUpperCase()!=="OK") throw new Error("Не удалось собрать файл");
            descriptors.push({name:filename,kind:i===0?"rvcModel":"rvcIndex",dir:""});
        }
        const current = await this.rvcInfo(port), target=current.modelSlots[empty];
        if (target && (target.voiceChangerType || target.modelFile || target.name)) throw new Error("Слот занят другим процессом. Импорт остановлен.");
        if(this.stopped) throw new Error("Плагин остановлен");
        report("Установка модели…");
        await this.rvcRequest(port,"/load_model",{slot:empty,isHalf:"false",params:JSON.stringify({voiceChangerType:"RVC",slot:empty,isSampleMode:false,sampleId:"",files:descriptors,params:{}})},180000);
        const result = await this.rvcInfo(port), installed=result.modelSlots[empty];
        if (!installed || installed.voiceChangerType!=="RVC" || !String(installed.modelFile||"").endsWith(descriptors[0].name)) throw new Error("Сервер не подтвердил установку модели");
        return empty;
    }

    rvcPanel(h, aiSel) {
        const panel = h("div",{class:"studio-card"});
        const status = h("p",{role:"status"},"Подключите локальный RVC-движок");
        const port = h("input",{type:"number",min:1,max:65535,value:this.S.rvcPort||18888,onChange:e=>{this.S.rvcPort=Number(e.target.value);this.save();}});
        const model=h("input",{type:"file",accept:".pth,.onnx"});
        const index=h("input",{type:"file",accept:".index"});
        const slots=h("select",{});
        const trust=h("input",{type:"checkbox",checked:false});
        const tune=h("input",{type:"number",min:-24,max:24,step:1,value:0});
        const ratio=h("input",{type:"number",min:0,max:1,step:0.05,value:0.3});
        let busy=false;
        const show = v=>{status.textContent=v;};
        const refresh = async (preferred) => {
            const data=await this.rvcInfo(port.value);
            slots.replaceChildren();
            data.modelSlots.forEach((v,i)=>{
                if(v && v.voiceChangerType==="RVC" && v.modelFile) slots.append(h("option",{value:String(i)},String(i)+" · "+(v.name||v.modelFile)));
            });
            if (preferred!==undefined) slots.value=String(preferred);
            else if(data.modelSlotIndex!==undefined) slots.value=String(data.modelSlotIndex);
            if(!slots.value && slots.options.length) slots.selectedIndex=0;
            show("RVC подключён · моделей: "+slots.options.length);
            return data;
        };
        const activate = async () => {
            if(slots.value==="") throw new Error("Выберите модель");
            const slot=Number(slots.value);
            const data=await this.rvcInfo(port.value);
            if(data.modelSlots[slot]?.voiceChangerType!=="RVC") throw new Error("Слот RVC недоступен");
            await this.rvcRequest(port.value,"/update_settings",{key:"modelSlotIndex",val:slot},180000);
            const state=await this.rvcInfo(port.value);
            if(Number(state.modelSlotIndex)!==slot) throw new Error("Модель не выбрана сервером");
            show("Модель выбрана: "+slots.options[slots.selectedIndex].textContent);
        };
        const run=async task=>{
            if(busy||this.rvcBusy)return;
            busy=true;this.rvcBusy=true;
            const controls=[...panel.querySelectorAll("button,input,select")];
            controls.forEach(el=>el.disabled=true);
            try{await task();}catch(e){show("Ошибка: "+e.message+" · проверьте запуск VCClient и разрешённые origins.");}
            finally{busy=false;this.rvcBusy=false;controls.forEach(el=>el.disabled=false);}
        };
        const button=(label,task)=>h("button",{class:"btn",onClick:()=>run(task)},label);
        panel.append(
            h("h3",{},"AI Voice Models · RVC"),
            h("p",{},"Импорт прямо из MicEQ. Для вычислений нужен запущенный локально w-okada VCClient 1.x (HTTP, 127.0.0.1)."),
            h("div",{class:"studio-card"},
                h("h3",{},"Локальный движок · Windows"),
                h("p",{},"Установщик скачивает официальную сборку 1.5.3.18a (около 3,2 ГБ), сверяет SHA-256 и запускает VCClient после подтверждения. Выберите NVIDIA или AMD/Intel/CPU. Для первого запуска нужен интернет; преобразование голоса локальное."),
                button("Скачать установщик RVC",async()=>{this.downloadRvcSetup();show("Запустите скачанный MicEQ-Setup.cmd вручную.");}),
                button("Диагностика локального сервера",async()=>show(await this.diagnoseRvc(port.value))),
                h("p",{},"Запуск установки осуществляется вручную, без скрытого запуска программ. Оставьте приложение VCClient открытым."),
                h("a",{href:"https://huggingface.co/wok000/vcclient000/tree/main",target:"_blank",rel:"noopener noreferrer"},"Официальные архивы VCClient")
            ),
            h("div",{class:"srow"},h("span",{},"Порт локального сервера"),port,h("span",{})),
            button("Подключиться / обновить",()=>refresh()),
            h("div",{class:"srow"},h("span",{},"Модель .pth / .onnx"),model,h("span",{})),
            h("div",{class:"srow"},h("span",{},"Индекс .index (необязательно)"),index,h("span",{})),
            h("p",{},"Файлы .pth могут выполнять код при загрузке Python. Используйте только проверенные файлы и разрешённые голосовые модели."),
            h("label",{},trust," Я доверяю источнику выбранных файлов"),
            h("div",{style:"margin:10px 0"},button("Импортировать в свободный слот",async()=>{
                if(!trust.checked) throw new Error("Подтвердите доверие к файлам");
                const slot=await this.rvcImport(port.value,model.files[0],index.files[0],show);
                await refresh(slot);
                show("Импорт завершён. Нажмите «Активировать».");
                trust.checked=false;
            })),
            h("div",{class:"srow"},h("span",{},"Установленная модель"),slots,h("span",{})),
            button("Активировать",activate),
            h("div",{class:"srow"},h("span",{},"Тон RVC (полутона)"),tune,h("span",{})),
            h("div",{class:"srow"},h("span",{},"Index ratio"),ratio,h("span",{})),
            button("Применить параметры",async()=>{
                const t=Number(tune.value),r=Number(ratio.value);
                if(!Number.isInteger(t)||t< -24||t>24||!Number.isFinite(r)||r<0||r>1)throw new Error("Недопустимые параметры");
                const info=await this.rvcInfo(port.value);
                if(slots.value===""||Number(info.modelSlotIndex)!==Number(slots.value))throw new Error("Сначала активируйте выбранную модель");
                await this.rvcRequest(port.value,"/update_settings",{key:"tran",val:t});
                await this.rvcRequest(port.value,"/update_settings",{key:"indexRatio",val:r});
                const next=await this.rvcInfo(port.value);
                if(Number(next.tran)!==t||Math.abs(Number(next.indexRatio)-r)>0.001||!Number.isFinite(Number(next.indexRatio)))throw new Error("Сервер не подтвердил параметры");
                show("Параметры применены.");
            }),
            status,
            h("p",{},"В VCClient включите преобразование и направьте выход на отдельный виртуальный кабель A. В MicEQ выберите CABLE-A Output как AI-вход, а CABLE Input как выход моста. Не используйте один кабель на обеих сторонах."),
            h("div",{class:"srow"},h("span",{},"Вход обработанного AI-сигнала"),aiSel,h("span",{}))
        );
        return panel;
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

        const aiSel = mkSel(v => { this.stopBridge(); this.S.aiInput=v; this.save(); });
        const inSel = mkSel(v => { this.S.bridgeIn = v; this.save(); });
        const outSel = mkSel(v => { this.S.bridgeOut = v; this.save(); });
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
                fill(aiSel,devs.filter(d=>d.kind==="audioinput"),this.S.aiInput,"aiInput");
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
            return h("div",{class:"srow"},h("span",{},label),input,val);
        };
        const mode = mkSel(v=>{ this.stopBridge(); this.stopTest(); this.S.mode=v; this.updateAll(); });
        [["clean","Чистый голос"],["voice","Изменение голоса"],["ai","AI / внешний RVC"]].forEach(([v,l])=>mode.append(h("option",{value:v},l)));
        mode.value=this.S.mode;
        const aiBlock = this.rvcPanel(h, aiSel);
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
