/*
 * SERVIDOR WATERVENDOR IOT V5.2 - FRANQUIA MASTER, PAINEL MOBILE & TOTALIZADORES
 * Integração: Google Sheets (Cache), Mercado Pago Dinâmico, MQTT (Comandos + Status) e Auto-Ping.
 */

require('dotenv').config();
const express = require('express');
const cors = require('cors');
const bodyParser = require('body-parser');
const axios = require('axios');
const { JWT } = require('google-auth-library');
const { GoogleSpreadsheet } = require('google-spreadsheet');
const mqtt = require('mqtt');
const { MercadoPagoConfig, Preference, Payment } = require('mercadopago');

const app = express();
app.use(bodyParser.json());
app.use(cors());
app.use('/firmware', express.static('firmware'));
// ==================================================================
// --- 1. CONFIGURAÇÕES E VALIDAÇÕES DE AMBIENTE
// ==================================================================
const SPREADSHEET_ID = process.env.GOOGLE_SPREADSHEET_ID;
const SERVER_URL = process.env.SERVER_URL; // Ex: https://watervendor-server.onrender.com

if (!SPREADSHEET_ID || !SERVER_URL) {
    console.error("❌ ERRO CRÍTICO: Variáveis GOOGLE_SPREADSHEET_ID ou SERVER_URL em falta!");
}

const serviceAccountAuth = new JWT({
    email: process.env.GOOGLE_SERVICE_EMAIL,
    key: process.env.GOOGLE_PRIVATE_KEY ? process.env.GOOGLE_PRIVATE_KEY.replace(/\\n/g, '\n') : '',
    scopes: ['https://www.googleapis.com/auth/spreadsheets'],
});

// ==================================================================
// --- 2. SISTEMA DE MEMÓRIA CACHE E IDEMPOTÊNCIA
// ==================================================================
let CACHE_USUARIOS = [];
let CACHE_MAQUINAS = {};
let CACHE_TOKENS = {};
const CACHE_STATUS = {}; // Guarda o último JSON recebido em watervendor/+/status
const pagamentosProcessados = new Set(); // Evita liberação duplicada de Pix

async function atualizarMemoriaCache() {
    try {
        console.log("⏳ Atualizando memória cache a partir do Google Sheets...");
        const doc = new GoogleSpreadsheet(SPREADSHEET_ID, serviceAccountAuth);
        await doc.loadInfo();

        const abaUsuarios = doc.sheetsByTitle['usuarios'];
        const linhasUsuarios = await abaUsuarios.getRows();
        CACHE_USUARIOS = linhasUsuarios.map(row => ({
            nome_dono: String(row.get('nome_dono') || '').trim(),
            login: String(row.get('login') || '').trim(),
            senha: String(row.get('senha') || '').trim()
        }));

        const abaMaquinas = doc.sheetsByTitle['maquinas_precos'];
        const linhasMaquinas = await abaMaquinas.getRows();
        const novoCacheMaquinas = {};
        linhasMaquinas.forEach(row => {
            const id = String(row.get('id_maquina') || '').trim();
            if (!id) return;
            novoCacheMaquinas[id] = {
                id_maquina: id,
                nome_dono: String(row.get('nome_dono') || '').trim(),
                preco_5l: parseFloat(String(row.get('preco_5l') || '0').replace(',', '.')),
                preco_10l: parseFloat(String(row.get('preco_10l') || '0').replace(',', '.')),
                preco_20l: parseFloat(String(row.get('preco_20l') || '0').replace(',', '.'))
            };
        });
        CACHE_MAQUINAS = novoCacheMaquinas;

        const abaTokens = doc.sheetsByTitle['tokens_mp'];
        const linhasTokens = await abaTokens.getRows();
        const novoCacheTokens = {};
        linhasTokens.forEach(row => {
            const dono = String(row.get('nome_dono') || '').trim();
            if (dono) novoCacheTokens[dono] = String(row.get('token_mp') || '').trim();
        });
        CACHE_TOKENS = novoCacheTokens;

        console.log("✅ Cache do sistema atualizado com sucesso!");
    } catch (error) {
        console.error("❌ Erro ao atualizar o cache:", error.message);
    }
}

atualizarMemoriaCache();
setInterval(atualizarMemoriaCache, 5 * 60 * 1000);

// ==================================================================
// --- 3. CONEXÃO MQTT (HIVEMQ CLOUD)
// ==================================================================
const mqttClient = mqtt.connect(
    process.env.MQTT_BROKER_URL || "mqtts://89c0f9913b464fe793a20c71d78ec5c6.s1.eu.hivemq.cloud:8883",
    {
        username: process.env.MQTT_USERNAME || "servidor_nodejs",
        password: process.env.MQTT_PASSWORD || "Water2025",
        rejectUnauthorized: false
    }
);

mqttClient.on('connect', () => {
    console.log("📡 Conectado ao Broker MQTT com sucesso.");
    mqttClient.subscribe("watervendor/+/status", (err) => {
        if (err) console.error("❌ Erro ao assinar tópico de status:", err.message);
        else console.log("📥 Escutando telemetria em watervendor/+/status");
    });
});

mqttClient.on('message', (topic, message) => {
    const partes = topic.split('/');
    if (partes.length === 3 && partes[0] === 'watervendor' && partes[2] === 'status') {
        const idMaquina = partes[1];
        try {
            const dados = JSON.parse(message.toString());
            CACHE_STATUS[idMaquina] = {
                ...dados,
                recebido_em: new Date().toISOString()
            };
            console.log(`📊 [STATUS ${idMaquina}]: ${dados.evento} (${dados.detalhe || '-'}) | Filtro: ${dados.total_filtro_l ?? '-'}L | Geral: ${dados.total_geral_l ?? '-'}L`);
        } catch (e) {
            console.error(`⚠️ Status inválido recebido de ${idMaquina}`);
        }
    }
});

mqttClient.on('error', (err) => console.error("❌ Erro MQTT:", err.message));

// ==================================================================
// --- FUNÇÃO AUXILIAR DE AUTENTICAÇÃO E POSSE DA MÁQUINA
// ==================================================================
function autenticarEDono(login, senha, id_maquina = null) {
    const usuarioValido = CACHE_USUARIOS.find(
        u => u.login === String(login || '').trim() && u.senha === String(senha || '').trim()
    );
    if (!usuarioValido) {
        return { erro: 401, mensagem: "Login ou senha inválidos." };
    }

    if (id_maquina !== null) {
        const maquina = CACHE_MAQUINAS[id_maquina];
        if (!maquina) {
            return { erro: 404, mensagem: "Máquina não encontrada." };
        }
        if (maquina.nome_dono !== usuarioValido.nome_dono) {
            return { erro: 403, mensagem: "Acesso negado: esta máquina pertence a outro franqueado." };
        }
        return { usuario: usuarioValido, maquina };
    }

    return { usuario: usuarioValido };
}

// ==================================================================
// --- 4. ROTA DO CLIENTE (PÁGINA DO QR CODE)
// ==================================================================
app.get('/maquina/:id_maquina', (req, res) => {
    const { id_maquina } = req.params;
    const dadosMaquina = CACHE_MAQUINAS[id_maquina];

    if (!dadosMaquina) {
        return res.status(404).send("<h1>Máquina não encontrada no sistema.</h1>");
    }

    res.send(`
        <!DOCTYPE html>
        <html lang="pt-BR">
        <head>
            <meta charset="UTF-8">
            <meta name="viewport" content="width=device-width, initial-scale=1.0">
            <title>Comprar Água</title>
            <style>
                body { font-family: Arial, sans-serif; text-align: center; background: #f4f7f6; padding: 20px; color: #333; }
                .container { max-width: 400px; margin: auto; background: white; padding: 30px; border-radius: 15px; box-shadow: 0 4px 10px rgba(0,0,0,0.1); }
                h1 { color: #0077b6; margin-bottom: 5px; }
                .btn { display: block; width: 100%; padding: 15px; margin: 15px 0; font-size: 18px; font-weight: bold; color: white; background: #0096c7; border: none; border-radius: 8px; cursor: pointer; transition: 0.2s; }
                .btn:hover { background: #0077b6; }
                .price { font-size: 14px; display: block; font-weight: normal; opacity: 0.9; }
            </style>
        </head>
        <body>
            <div class="container">
                <h1>Pureza & Saúde</h1>
                <p>Máquina <strong>${id_maquina.toUpperCase()}</strong></p>
                <button class="btn" onclick="pagar(5)">5 Litros <span class="price">R$ ${dadosMaquina.preco_5l.toFixed(2)}</span></button>
                <button class="btn" onclick="pagar(10)">10 Litros <span class="price">R$ ${dadosMaquina.preco_10l.toFixed(2)}</span></button>
                <button class="btn" onclick="pagar(20)">20 Litros <span class="price">R$ ${dadosMaquina.preco_20l.toFixed(2)}</span></button>
            </div>
            <script>
                async function pagar(volume) {
                    const res = await fetch('/criar_pagamento', {
                        method: 'POST',
                        headers: {'Content-Type': 'application/json'},
                        body: JSON.stringify({ id_maquina: '${id_maquina}', volume: volume })
                    });
                    const dados = await res.json();
                    if(dados.link_pagamento) window.location.href = dados.link_pagamento;
                    else alert('Erro ao gerar pagamento.');
                }
            </script>
        </body>
        </html>
    `);
});

// ==================================================================
// --- 5. GERAÇÃO DINÂMICA DE PAGAMENTO (MERCADO PAGO)
// ==================================================================
app.post('/criar_pagamento', async (req, res) => {
    try {
        const { id_maquina, volume } = req.body;
        const dadosMaquina = CACHE_MAQUINAS[id_maquina];
        if (!dadosMaquina) return res.status(404).json({ error: "Máquina inválida." });

        let precoFinal = volume === 5 ? dadosMaquina.preco_5l : (volume === 10 ? dadosMaquina.preco_10l : dadosMaquina.preco_20l);
        const tokenDono = CACHE_TOKENS[dadosMaquina.nome_dono];

        if (!tokenDono) return res.status(500).json({ error: "Conta financeira ausente." });

        const mpClient = new MercadoPagoConfig({ accessToken: tokenDono });
        const preference = new Preference(mpClient);

        const webhookInteligente = `${SERVER_URL}/webhook?maquina=${id_maquina}`;

        const mpRes = await preference.create({
            body: {
                items: [{ title: `Água ${volume}L - ${id_maquina}`, quantity: 1, unit_price: precoFinal }],
                payer: { email: `cliente_${Date.now()}@watervendor.com` },
                payment_methods: { excluded_payment_types: [{ id: "ticket" }], installments: 1 },
                notification_url: webhookInteligente,
                external_reference: `${id_maquina}|${volume}`
            }
        });

        res.json({ status: "ok", link_pagamento: mpRes.init_point });
    } catch (error) {
        console.error("Erro MP:", error);
        res.status(500).json({ error: "Falha interna" });
    }
});

// ==================================================================
// --- 6. WEBHOOK INTELIGENTE (COM FILTRO E ANTI-DUPLICIDADE)
// ==================================================================
app.post('/webhook', async (req, res) => {
    const tipo = req.body?.type || req.query?.topic;
    if (tipo && tipo !== 'payment') {
        return res.status(200).send("OK");
    }

    const idBruto = req.query.id || req.query['data.id'] || req.body?.data?.id || req.body?.id;
    const idMaquinaPredefinida = req.query.maquina;

    if (!idBruto || !idMaquinaPredefinida) {
        return res.status(200).send("OK");
    }

    const idPagamento = String(idBruto);

    if (pagamentosProcessados.has(idPagamento)) {
        console.log(`⚠️ Pagamento ${idPagamento} já processado. Ignorando duplicata.`);
        return res.status(200).send("OK");
    }

    const dadosMaquina = CACHE_MAQUINAS[idMaquinaPredefinida];
    if (dadosMaquina) {
        try {
            const tokenDono = CACHE_TOKENS[dadosMaquina.nome_dono];
            const mpClient = new MercadoPagoConfig({ accessToken: tokenDono });
            const payment = new Payment(mpClient);

            const info = await payment.get({ id: idPagamento });

            if (info && info.status === 'approved') {
                if (pagamentosProcessados.has(idPagamento)) {
                    console.log(`⚠️ Pagamento ${idPagamento} bloqueado na trava simultânea.`);
                    return res.status(200).send("OK");
                }
                pagamentosProcessados.add(idPagamento);
                setTimeout(() => pagamentosProcessados.delete(idPagamento), 60 * 60 * 1000);

                const [maquina, volumeStr] = info.external_reference.split('|');
                const volume = parseInt(volumeStr, 10);

                const topico = `watervendor/${maquina}/comandos`;
                const payload = JSON.stringify({ msg: volume });

                mqttClient.publish(topico, payload, { qos: 1 });
                console.log(`💰 APROVADO: Liberados ${volume}L na máquina ${maquina} (ID: ${idPagamento})`);
            }
        } catch (error) {
            console.error(`Erro webhook da máquina ${idMaquinaPredefinida}:`, error.message);
        }
    }

    res.status(200).send("OK");
});

// ==================================================================
// --- 7. PAINEL MOBILE DO FRANQUEADO E APIs V5.2
// ==================================================================
app.post('/api/login', (req, res) => {
    const { login, senha } = req.body;
    const auth = autenticarEDono(login, senha);
    if (auth.erro) return res.status(auth.erro).json({ error: auth.mensagem });

    const minhasMaquinas = Object.values(CACHE_MAQUINAS)
        .filter(m => m.nome_dono === auth.usuario.nome_dono)
        .map(m => m.id_maquina);

    res.json({
        success: true,
        nome_dono: auth.usuario.nome_dono,
        maquinas: minhasMaquinas
    });
});

app.post('/api/liberacao_manual', (req, res) => {
    const { login, senha, id_maquina, volume } = req.body;
    const auth = autenticarEDono(login, senha, id_maquina);
    if (auth.erro) return res.status(auth.erro).json({ error: auth.mensagem });

    const volInt = parseInt(volume, 10);
    if (isNaN(volInt) || volInt <= 0 || volInt > 50) {
        return res.status(400).json({ error: "Volume inválido (use entre 1 e 50 litros)." });
    }

    const topico = `watervendor/${id_maquina}/comandos`;
    mqttClient.publish(topico, JSON.stringify({ msg: volInt }), { qos: 1 });
    console.log(`🚨 MANUAL: ${auth.usuario.nome_dono} acionou ${volInt}L na máquina ${id_maquina}`);

    res.json({ success: true, message: `Comando de ${volInt}L enviado para ${id_maquina}!` });
});

app.post('/api/comando_maquina', (req, res) => {
    const { login, senha, id_maquina, cmd, fator, url } = req.body;
    const auth = autenticarEDono(login, senha, id_maquina);
    if (auth.erro) return res.status(auth.erro).json({ error: auth.mensagem });

    const comando = String(cmd || '').toUpperCase();
    let payloadObj = null;

    if (comando === 'STOP' || comando === 'STATUS' || comando === 'REBOOT' || comando === 'RESET_FILTRO') {
        payloadObj = { cmd: comando };
    } else if (comando === 'CALIBRAR') {
        const valorFator = parseFloat(String(fator || '').replace(',', '.'));
        if (isNaN(valorFator) || valorFator < 50 || valorFator > 5000) {
            return res.status(400).json({ error: "Fator inválido. Use um valor entre 50 e 5000." });
        }
        payloadObj = { cmd: 'CALIBRAR', fator: valorFator };
    } else if (comando === 'UPDATE') {
        const urlLimpa = String(url || '').trim();
        if (!urlLimpa.startsWith('https://') && !urlLimpa.startsWith('http://')) {
            return res.status(400).json({ error: "URL do arquivo .bin inválida." });
        }
        payloadObj = { cmd: 'UPDATE', url: urlLimpa };
    } else {
        return res.status(400).json({ error: "Comando não reconhecido." });
    }

    const topico = `watervendor/${id_maquina}/comandos`;
    mqttClient.publish(topico, JSON.stringify(payloadObj), { qos: 1 });
    console.log(`🛠️ CMD [${comando}]: ${auth.usuario.nome_dono} -> ${id_maquina}`);

    res.json({ success: true, message: `Comando ${comando} enviado para ${id_maquina}.` });
});

app.post('/api/status_maquina', (req, res) => {
    const { login, senha, id_maquina } = req.body;
    const auth = autenticarEDono(login, senha, id_maquina);
    if (auth.erro) return res.status(auth.erro).json({ error: auth.mensagem });

    res.json({
        success: true,
        status: CACHE_STATUS[id_maquina] || null
    });
});

app.get('/painel', (req, res) => {
    res.send(`
        <!DOCTYPE html>
        <html lang="pt-BR">
        <head>
            <meta charset="UTF-8">
            <meta name="viewport" content="width=device-width, initial-scale=1.0">
            <title>Painel WaterVendor</title>
            <style>
                * { box-sizing: border-box; }
                body { font-family: Arial, sans-serif; background: #eef2f5; margin: 0; padding: 16px; color: #222; }
                .card { max-width: 440px; margin: 0 auto 16px; background: #fff; padding: 20px; border-radius: 14px; box-shadow: 0 4px 12px rgba(0,0,0,0.08); }
                h2 { margin: 0 0 6px; color: #0077b6; text-align: center; }
                h3 { margin: 16px 0 8px; font-size: 14px; color: #555; text-transform: uppercase; letter-spacing: 0.5px; }
                p.sub { margin: 0 0 16px; text-align: center; font-size: 13px; color: #666; }
                input, select { width: 100%; padding: 12px; margin-bottom: 10px; border: 1px solid #ccc; border-radius: 8px; font-size: 16px; }
                .grid-2 { display: grid; grid-template-columns: 1fr 1fr; gap: 10px; }
                button { width: 100%; padding: 13px; border: none; border-radius: 8px; font-size: 15px; font-weight: bold; color: #fff; cursor: pointer; }
                .btn-primary { background: #0077b6; }
                .btn-water { background: #0096c7; }
                .btn-danger { background: #d62828; font-size: 16px; margin-top: 8px; }
                .btn-warn { background: #e76f51; }
                .btn-sec { background: #495057; }
                .btn-out { background: #adb5bd; color: #222; margin-top: 14px; padding: 10px; font-size: 13px; }
                button:active { opacity: 0.85; }
                .hidden { display: none; }
                .msg { padding: 10px; border-radius: 8px; font-size: 13px; margin-top: 10px; text-align: center; display: none; }
                .msg.ok { background: #d8f3dc; color: #1b4332; display: block; }
                .msg.err { background: #ffd6d6; color: #7f1d1d; display: block; }
                .status-box { background: #f8f9fa; border: 1px solid #dee2e6; border-radius: 8px; padding: 12px; font-size: 13px; line-height: 1.65; margin-top: 10px; }
                .totais { display: grid; grid-template-columns: 1fr 1fr; gap: 8px; margin-top: 10px; }
                .total-card { background: #e6f4fa; border: 1px solid #b6e0f2; border-radius: 8px; padding: 10px; text-align: center; }
                .total-card span { display: block; font-size: 11px; color: #005f8a; text-transform: uppercase; font-weight: bold; }
                .total-card strong { font-size: 18px; color: #003e5c; }
                details { margin-top: 14px; border-top: 1px solid #eee; padding-top: 10px; }
                summary { font-size: 13px; font-weight: bold; color: #555; cursor: pointer; margin-bottom: 8px; }
            </style>
        </head>
        <body>
            <div id="tela-login" class="card">
                <h2>WaterVendor</h2>
                <p class="sub">Painel do Franqueado (V5.2)</p>
                <input type="text" id="login" placeholder="Usuário" autocomplete="username">
                <input type="password" id="senha" placeholder="Senha" autocomplete="current-password">
                <button class="btn-primary" onclick="fazerLogin()">Entrar</button>
                <div id="msg-login" class="msg"></div>
            </div>

            <div id="tela-painel" class="card hidden">
                <h2>WaterVendor</h2>
                <p class="sub">Olá, <strong id="lbl-dono"></strong></p>

                <label for="sel-maquina" style="font-size:13px;font-weight:bold;">Máquina:</label>
                <select id="sel-maquina" onchange="buscarStatusLocal()"></select>

                <div class="totais">
                    <div class="total-card">
                        <span>Filtro Atual</span>
                        <strong id="val-filtro">-- L</strong>
                    </div>
                    <div class="total-card">
                        <span>Total Geral</span>
                        <strong id="val-geral">-- L</strong>
                    </div>
                </div>

                <div id="msg-painel" class="msg"></div>

                <h3>Liberação Manual</h3>
                <div class="grid-2">
                    <button class="btn-water" onclick="liberar(1)">💧 1 Litro</button>
                    <button class="btn-water" onclick="liberar(5)">💧 5 Litros</button>
                    <button class="btn-water" onclick="liberar(10)">💧 10 Litros</button>
                    <button class="btn-water" onclick="liberar(20)">💧 20 Litros</button>
                </div>

                <h3>Emergência</h3>
                <button class="btn-danger" onclick="enviarCmd('STOP')">🛑 PARAR VÁLVULA (STOP)</button>

                <h3>Diagnóstico Remoto</h3>
                <div class="grid-2">
                    <button class="btn-sec" onclick="pedirStatus()">📡 Atualizar Status</button>
                    <button class="btn-warn" onclick="confirmarReboot()">🔄 Reiniciar ESP32</button>
                </div>
                <div id="box-status" class="status-box">Nenhum status recebido ainda. Clique em "Atualizar Status".</div>

                <details>
                    <summary>🚰 Manutenção do Filtro</summary>
                    <p style="font-size:12px;color:#666;margin:0 0 10px;">Zere este contador somente após a troca do refil. O total geral da máquina permanece intacto.</p>
                    <button class="btn-warn" onclick="confirmarResetFiltro()">🧹 Zerar Contador do Filtro</button>
                </details>

                <details>
                    <summary>⚙️ Calibração de Fluxo (Pulsos/L)</summary>
                    <input type="number" step="0.1" id="inp-fator" placeholder="Ex: 450.0 (entre 50 e 5000)">
                    <button class="btn-primary" onclick="calibrar()">💾 Salvar Calibração</button>
                </details>

                <details>
                    <summary>⬆️ Atualização Remota (OTA)</summary>
                    <input type="url" id="inp-url" placeholder="https://.../firmware.bin">
                    <button class="btn-warn" onclick="atualizarOTA()">Enviar OTA</button>
                </details>

                <button class="btn-out" onclick="sair()">Sair do Painel</button>
            </div>

            <script>
                let cred = { login: '', senha: '' };

                function mostrarMsg(id, texto, ok) {
                    const el = document.getElementById(id);
                    el.textContent = texto;
                    el.className = 'msg ' + (ok ? 'ok' : 'err');
                }

                async function postJSON(url, body) {
                    const res = await fetch(url, {
                        method: 'POST',
                        headers: { 'Content-Type': 'application/json' },
                        body: JSON.stringify(body)
                    });
                    const data = await res.json();
                    if (!res.ok) throw new Error(data.error || 'Erro na requisição');
                    return data;
                }

                async function fazerLogin() {
                    const login = document.getElementById('login').value.trim();
                    const senha = document.getElementById('senha').value.trim();
                    if (!login || !senha) return mostrarMsg('msg-login', 'Preencha usuário e senha.', false);

                    try {
                        const data = await postJSON('/api/login', { login, senha });
                        cred = { login, senha };
                        document.getElementById('lbl-dono').textContent = data.nome_dono;
                        const sel = document.getElementById('sel-maquina');
                        sel.innerHTML = '';
                        if (data.maquinas.length === 0) {
                            return mostrarMsg('msg-login', 'Nenhuma máquina vinculada a este usuário.', false);
                        }
                        data.maquinas.forEach(m => {
                            const opt = document.createElement('option');
                            opt.value = m;
                            opt.textContent = m.toUpperCase();
                            sel.appendChild(opt);
                        });
                        document.getElementById('tela-login').classList.add('hidden');
                        document.getElementById('tela-painel').classList.remove('hidden');
                        buscarStatusLocal();
                    } catch (e) {
                        mostrarMsg('msg-login', e.message, false);
                    }
                }

                function maqAtual() {
                    return document.getElementById('sel-maquina').value;
                }

                async function liberar(volume) {
                    if (!confirm('Liberar ' + volume + 'L manualmente na ' + maqAtual().toUpperCase() + '?')) return;
                    try {
                        const data = await postJSON('/api/liberacao_manual', { ...cred, id_maquina: maqAtual(), volume });
                        mostrarMsg('msg-painel', data.message, true);
                    } catch (e) {
                        mostrarMsg('msg-painel', e.message, false);
                    }
                }

                async function enviarCmd(cmd, extra = {}) {
                    try {
                        const data = await postJSON('/api/comando_maquina', { ...cred, id_maquina: maqAtual(), cmd, ...extra });
                        mostrarMsg('msg-painel', data.message, true);
                    } catch (e) {
                        mostrarMsg('msg-painel', e.message, false);
                    }
                }

                function confirmarReboot() {
                    if (confirm('Reiniciar o ESP32 da ' + maqAtual().toUpperCase() + '?')) {
                        enviarCmd('REBOOT');
                    }
                }

                function confirmarResetFiltro() {
                    if (confirm('ZERAR o contador do filtro da ' + maqAtual().toUpperCase() + '? Confirme apenas se o refil foi trocado.')) {
                        enviarCmd('RESET_FILTRO');
                        setTimeout(buscarStatusLocal, 1800);
                    }
                }

                async function pedirStatus() {
                    await enviarCmd('STATUS');
                    document.getElementById('box-status').textContent = 'Aguardando resposta do ESP32...';
                    setTimeout(buscarStatusLocal, 1800);
                }

                async function buscarStatusLocal() {
                    try {
                        const data = await postJSON('/api/status_maquina', { ...cred, id_maquina: maqAtual() });
                        const box = document.getElementById('box-status');
                        const elFiltro = document.getElementById('val-filtro');
                        const elGeral = document.getElementById('val-geral');

                        if (!data.status) {
                            elFiltro.textContent = '-- L';
                            elGeral.textContent = '-- L';
                            box.textContent = 'Nenhum status recebido ainda desde o último restart do servidor.';
                            return;
                        }
                        const s = data.status;
                        const hora = new Date(s.recebido_em).toLocaleString('pt-BR');
                        elFiltro.textContent = (s.total_filtro_l !== undefined) ? Number(s.total_filtro_l).toFixed(2) + ' L' : '-- L';
                        elGeral.textContent  = (s.total_geral_l  !== undefined) ? Number(s.total_geral_l).toFixed(2)  + ' L' : '-- L';

                        box.innerHTML =
                            '<strong>Evento:</strong> ' + (s.evento || '-') + ' (' + (s.detalhe || '-') + ')<br>' +
                            '<strong>Calibração:</strong> ' + (s.fator_calibracao ?? '-') + ' pulsos/L<br>' +
                            '<strong>Wi-Fi (RSSI):</strong> ' + (s.rssi ?? '-') + ' dBm<br>' +
                            '<strong>IP Local:</strong> ' + (s.ip || '-') + '<br>' +
                            '<strong>Ligada há:</strong> ' + (s.uptime_s ?? '-') + ' s<br>' +
                            '<strong>Atualizado em:</strong> ' + hora;
                    } catch (e) {
                        mostrarMsg('msg-painel', e.message, false);
                    }
                }

                function calibrar() {
                    const fator = document.getElementById('inp-fator').value;
                    if (!fator) return mostrarMsg('msg-painel', 'Informe o fator de calibração.', false);
                    if (confirm('Salvar novo fator ' + fator + ' pulsos/L na ' + maqAtual().toUpperCase() + '?')) {
                        enviarCmd('CALIBRAR', { fator });
                        setTimeout(buscarStatusLocal, 1800);
                    }
                }

                function atualizarOTA() {
                    const url = document.getElementById('inp-url').value.trim();
                    if (!url) return mostrarMsg('msg-painel', 'Informe a URL do arquivo .bin.', false);
                    if (confirm('Iniciar atualização OTA na ' + maqAtual().toUpperCase() + '? Certifique-se de ter testado o .bin em bancada.')) {
                        enviarCmd('UPDATE', { url });
                    }
                }

                function sair() {
                    cred = { login: '', senha: '' };
                    document.getElementById('senha').value = '';
                    document.getElementById('tela-painel').classList.add('hidden');
                    document.getElementById('tela-login').classList.remove('hidden');
                }
            </script>
        </body>
        </html>
    `);
});

// ==================================================================
// --- 8. SISTEMA ANTI-SLEEP INTERNO (AUTO-PING)
// ==================================================================
app.get('/', (req, res) => res.send('Servidor WaterVendor Master V5.2 Online 🚀'));

setInterval(() => {
    if (SERVER_URL) {
        axios.get(SERVER_URL)
            .then(() => console.log(`⏰ [Anti-Sleep] Auto-ping realizado com sucesso.`))
            .catch((error) => console.error(`⚠️ [Anti-Sleep] Falha:`, error.message));
    }
}, 14 * 60 * 1000);

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => console.log(`🚀 Servidor Master V5.2 a rodar na porta ${PORT}`));
