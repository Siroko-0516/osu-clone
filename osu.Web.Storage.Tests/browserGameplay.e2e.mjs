import assert from 'node:assert/strict';
import { checkRendererPixels } from './rendererPixels.mjs';
import { chromium } from 'playwright';
import { createServer } from 'node:http';
import { readFile, mkdir } from 'node:fs/promises';
import { resolve, extname } from 'node:path';
import { spawnSync } from 'node:child_process';

const root = resolve(process.env.OSU_WEB_ROOT ?? '../artifacts/web/wwwroot');
const artifacts = resolve('browser-test-results');
await mkdir(artifacts, {recursive:true});
const fixtures = resolve(artifacts, 'maps');
const generated = spawnSync('python3', ['createSmokeMaps.py', fixtures], {stdio:'inherit'});
assert.equal(generated.status, 0);
const types = {'.html':'text/html','.js':'text/javascript','.mjs':'text/javascript','.json':'application/json','.wasm':'application/wasm','.css':'text/css','.dat':'application/octet-stream'};
const server = createServer(async (req,res) => {
    try {
        const pathname = decodeURIComponent(new URL(req.url, 'http://localhost').pathname);
        const file = resolve(root, '.' + (pathname === '/' ? '/index.html' : pathname));
        if (!file.startsWith(root + '/')) {res.writeHead(403).end();return;}
        const bytes = await readFile(file);
        res.writeHead(200, {'Content-Type':types[extname(file)] ?? 'application/octet-stream'}).end(bytes);
    } catch { res.writeHead(404).end(); }
});
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
const browser = await chromium.launch({headless:true,args:['--no-sandbox','--enable-unsafe-swiftshader','--enable-precise-memory-info','--autoplay-policy=no-user-gesture-required']});
const page = await browser.newPage({viewport:{width:1280,height:900}});
page.setDefaultTimeout(60000);
const errors=[];
page.on('pageerror',error=>errors.push(error.message));
async function openSolo() {
    await page.locator('.menu-disc').click();
    await page.locator('.menu-play').click();
    await page.locator('.enter-songs').click();
}
page.on('console',message=>{if(message.type()==='error') console.error('BROWSER:',message.text())});
try {
    await page.goto(`http://127.0.0.1:${server.address().port}`, {waitUntil:'networkidle',timeout:120000});
    await page.getByText('Player ready', {exact:true}).waitFor({timeout:120000});
    await page.getByLabel('Start menu',{exact:true}).waitFor();
    await page.screenshot({path:resolve(artifacts,'menu.png'),fullPage:true});
    await openSolo();
    await checkRendererPixels(page);
    await page.screenshot({path:resolve(artifacts,'library.png'),fullPage:true});
    // Menu navigation must not be swallowed by the game input bridge.
    await page.getByRole('button',{name:'Settings',exact:true}).focus();
    await page.keyboard.press('Tab');
    assert.notEqual(await page.evaluate(()=>document.activeElement.getAttribute('aria-label')),'Settings');
    // Passive completion is intentional here. No Fail must keep scoring all objects.
    const mods=async (...codes)=>{
        await page.locator('.mods-toggle').click();
        await page.locator('.mods-sheet header button').click();
        for (const code of codes) await page.locator('[data-mod="'+code+'"]').click();
        await page.locator('.mods-done').click();
    };
    await mods('NF');
    const failures=[];
    for (let mode=0;mode<4;mode++) {
      try {
        await page.locator('input[type=file]').setInputFiles(resolve(fixtures,`mode-${mode}.osz`));
        await page.getByRole('heading',{name:`Browser smoke ${mode}`,exact:true}).waitFor();
        const card=page.locator('.song-card').filter({has:page.getByRole('heading',{name:`Browser smoke ${mode}`,exact:true})});
        if(mode===0) await card.locator('.song-start').click();
        else if(mode===1) await page.locator('.footer-start').click();
        else await card.locator('.difficulty-list button').first().click();
        await page.waitForFunction(() => !document.querySelector('.play-section').hidden
            || /failed|Could not load/i.test(document.querySelector('.selection-status')?.textContent ?? ''));
        if (!await page.locator('.play-section').isVisible())
            throw new Error(await page.locator('.selection-status').innerText());
        await page.locator('.gameplay-hud').waitFor();
        if (mode===0) {
            await page.keyboard.press('Escape');
            await page.getByRole('heading',{name:'Paused',exact:true}).waitFor();
            const pausedScore=await page.locator('.gameplay-hud').innerText();
            await page.waitForTimeout(800);
            assert.equal(await page.locator('.gameplay-hud').innerText(),pausedScore);
            await page.getByRole('button',{name:'Resume play',exact:true}).click();
        }
        if (mode===1) await page.getByRole('button',{name:'Fullscreen',exact:true}).click();
        if(mode===0)await page.waitForTimeout(2500); // Capture visible slider geometry, not the empty lead-in.
        await page.screenshot({path:resolve(artifacts,`mode-${mode}.png`)});
        if(mode===3) {
            // Exercise real keyboard edges through the original mania judgement path.
            // Software rendering can leave the ruleset clock several seconds behind audio.
            const until=Date.now()+30000;
            while(Date.now()<until && !(await page.locator(".gameplay-result").isVisible())) {
                for(const key of ['d','f','j','k'])await page.keyboard.down(key);
                await page.waitForTimeout(75);
                for(const key of ['d','f','j','k'])await page.keyboard.up(key);
                await page.waitForTimeout(75);
            }
        }
        console.log(`STATE mode ${mode}:`,await page.evaluate(async()=>
            (await import('/js/browserHost.js?v=16-render-recovery')).playerDiagnostics()));
        // Completion must reach results both with misses and with keyboard input.
        await page.getByLabel('Play results',{exact:true}).waitFor({timeout:45000});
        assert.ok((await page.locator('.rank-stamp').innerText()).trim());
        assert.equal(await page.locator('.play-section').isVisible(),false);
        await page.getByText('Saved to this browser.',{exact:true}).waitFor();
        if(mode===3) {
            const score=Number((await page.locator('.result-grid strong').first().innerText()).replaceAll(',',''));
            assert.ok(score>0,'mania keyboard input must produce a scored judgement');
            console.log(`PASS mania keyboard judgements: score ${score}`);
        }
        assert.equal(await page.evaluate(()=>document.fullscreenElement !== null),false);
        await page.getByRole('button',{name:'Back to songs',exact:true}).click();
        await page.locator('.library-intro').waitFor();
        console.log(`PASS mode ${mode}: import, original ruleset, completion, score save, return`);
      } catch (error) {
        failures.push(`Mode ${mode}: ${error.message}`);
        console.log('FAILED STATE:',JSON.stringify(await page.evaluate(async()=>
            (await import('/js/browserHost.js?v=16-render-recovery')).playerDiagnostics())));
        console.error(`MODE ${mode} FAILED:`, await page.locator('body').innerText());
        await page.screenshot({path:resolve(artifacts,`failure-mode-${mode}.png`),fullPage:true});
        await page.reload({waitUntil:'networkidle'});
        await page.getByText('Player ready',{exact:true}).waitFor();
        await openSolo();
        if(mode===3) {
            const passive=page.locator('.song-card').filter({has:page.getByRole('heading',{name:'Browser smoke 3',exact:true})});
            await passive.locator('.difficulty-list button').first().click();
            await page.locator('.gameplay-hud').waitFor();
            await page.waitForTimeout(10000);
            console.log('PASSIVE MANIA STATE:',JSON.stringify(await page.evaluate(async()=>
                (await import('/js/browserHost.js?v=16-render-recovery')).playerDiagnostics())));
        }
      }
    }
    assert.deepEqual(failures,[]);
    await page.reload({waitUntil:'networkidle'});
    await page.getByText('Player ready',{exact:true}).waitFor();
    await page.locator('.resume-card').waitFor();
    await openSolo();
    assert.equal(await page.locator('.score-row').count(),4);
    assert.equal(await page.locator('.song-card').count(),4);
    const filter = page.getByLabel('게임 모드',{exact:true});
    await filter.selectOption('3');
    await page.waitForFunction(()=>document.querySelectorAll('.song-card').length===1);
    assert.match(await page.locator('.track-title').innerText(),/Browser smoke 3/);
    await filter.selectOption('-1');
    await page.waitForFunction(()=>document.querySelectorAll('.song-card').length===4);
    await page.getByLabel('정렬',{exact:true}).selectOption('title');
    await page.screenshot({path:resolve(artifacts,'carousel.png'),fullPage:true});
    await page.locator('input[type=file]').setInputFiles(resolve(fixtures,'dense.osz'));
    const dense=page.locator('.song-card').filter({has:page.getByRole('heading',{name:'Dense loading regression',exact:true})});
    await dense.waitFor();
    await mods('NF');
    for(let attempt=0;attempt<2;attempt++) {
        const started=Date.now();
        await dense.locator('.difficulty-list button').first().click();
        await page.locator('.gameplay-hud').waitFor({timeout:30000});
        await page.waitForTimeout(2500);
        await page.keyboard.press('Escape');
        await page.getByRole('heading',{name:'Paused',exact:true}).waitFor({timeout:10000});
        assert.equal(await page.locator('.host-failure').count(),0);
        await page.getByRole('button',{name:'Back to songs',exact:true}).click();
        await page.locator('.library-intro').waitFor();
        console.log(`PASS 1500-object map load/play/pause/exit ${attempt+1} in ${Date.now()-started}ms`);
    }
    await page.setViewportSize({width:1100,height:615});
    await page.locator('.selection-footer').waitFor();
    assert.ok(await page.evaluate(()=>document.querySelector('.carousel').getBoundingClientRect().bottom <= document.querySelector('.selection-footer').getBoundingClientRect().top+1),'tablet footer must not overlap songs');
    await page.screenshot({path:resolve(artifacts,'tablet.png')});
    await dense.locator('.song-start').click();
    await page.locator('.gameplay-hud').waitFor();
    await page.waitForFunction(async()=>{
        const host=await import('/js/browserHost.js?v=16-render-recovery');
        const state=(await host.playerDiagnostics()).managed;
        return state?.ready && state.audioRunning && state.audioTime>200 && state.rulesetTime>0;
    },null,{timeout:30000});
    await page.getByRole('button',{name:'나가기',exact:true}).click();
    await page.locator('.library-intro').waitFor();
    console.log('PASS tablet title starts audio and gameplay clock');
    await page.setViewportSize({width:390,height:844});
    await page.locator('input[type=file]').setInputFiles(resolve(fixtures,'large.osz'));
    await page.getByRole('heading',{name:'Large import check',exact:true}).waitFor();
    await page.reload({waitUntil:'networkidle'});
    await page.getByText('Player ready',{exact:true}).waitFor();
    await openSolo();
    await page.getByRole('heading',{name:'Large import check',exact:true}).waitFor();
    console.log('PASS 96 MiB video archive import and reload');
    await page.screenshot({path:resolve(artifacts,'mobile-library.png'),fullPage:true});
    assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth <= innerWidth), 'mobile layout must not overflow');
    await page.setViewportSize({width:1100,height:615});
    await page.locator('input[type=file]').setInputFiles(resolve(fixtures,'intro.osz'));
    const intro=page.locator('.song-card').filter({has:page.getByRole('heading',{name:'Intro and failure',exact:true})});
    await intro.waitFor();
    await mods('NF','SD','HT','DT','HR','HD');
    await intro.locator('.song-start').click();
    await page.locator('.skip-intro').waitFor();
    assert.equal(await page.locator('.play-mods').innerText(),'SD DT HD HR');
    await page.keyboard.press('Space');
    await page.locator('.skip-intro').waitFor({state:'hidden'});
    await page.locator('.fail-screen').waitFor({timeout:35000});
    assert.equal(await page.locator('.gameplay-result').count(),0);
    await page.locator('.retry-failed').click();
    await page.locator('.skip-intro').waitFor();
    await page.getByRole('button',{name:'나가기',exact:true}).click();
    await page.locator('.library-intro').waitFor();
    assert.equal(await page.locator('.score-row').count(),4,'a failed run must not be saved as a pass');
    console.log('PASS original mod selection, intro skip, failed attempt, retry and score isolation');
    assert.deepEqual(errors,[]);
    console.log('PASS persisted songs/scores, keyboard navigation and mobile layout');
} catch (error) {
    console.error('PAGE STATE:',await page.locator('body').innerText());
    console.error('PAGE ERRORS:',errors);
    await page.screenshot({path:resolve(artifacts,'failure.png'),fullPage:true});
    throw error;
} finally {
    await browser.close();
    await new Promise(resolve=>server.close(resolve));
}


