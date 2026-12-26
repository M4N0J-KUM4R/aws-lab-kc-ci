// Complete the initial Canvas module for learners whose survey responses
// have been authorized by the operator. Never invent an answer when a
// required question has no matching privacy/default choice.
import fs from 'node:fs';
import { launch, closeBrowser } from './browser.mjs';

const { CCET_STATE: state, CCET_COURSE_ID: courseId } = process.env;
if (!state || !fs.existsSync(state) || !Number(courseId)) throw Error('Missing Canvas state or course');
if (process.env.CCET_SURVEY_DEFAULTS !== '1') throw Error('Set CCET_SURVEY_DEFAULTS=1 only for authorized learners');
const root = `https://awsrestart.instructure.com/courses/${courseId}`;
const browser = await launch();
try {
  const context = await browser.newContext({ storageState: state });
  const page = await context.newPage();
  async function launchModule() {
    await page.goto(`${root}/modules`, { waitUntil: 'domcontentloaded', timeout: 60000 });
    const origin = 'https://awsrestart.instructure.com';
    const mr = await context.request.get(`${origin}/api/v1/courses/${courseId}/modules?per_page=100`, { timeout: 30000 });
    const modules = await mr.json();
    const module = modules.find(m => /AWS re\/Start Launch/i.test(m.name || ''));
    if (!module) throw Error('Launch module not found');
    const ir = await context.request.get(`${origin}/api/v1/courses/${courseId}/modules/${module.id}/items?per_page=100`, { timeout: 30000 });
    const items = await ir.json();
    return { module: { id: module.id, state: module.state }, items: items.map(x => ({ id: x.id, title: x.title, type: x.type, content_id: x.content_id, html_url: x.html_url, requirement: x.completion_requirement })) };
  }
  let data = await launchModule();
  console.log(JSON.stringify({ event: 'launch-module', courseId, state: data.module.state }));
  if (data.module.state === 'completed') process.exitCode = 0;
  else {
    const survey = data.items.find(x => /Learner Intake Survey/i.test(x.title));
    if (!survey) throw Error('Learner Intake Survey not found');
    if (!survey.requirement?.completed) {
      await page.goto(`${root}/quizzes/${survey.content_id}/take`, { waitUntil: 'domcontentloaded', timeout: 60000 });
      for (let attempt = 0; attempt < 5 && !(await page.locator('.question:visible').count()); attempt++) {
        const begin = page.getByRole('button', { name: 'Begin' }).first();
        if (await begin.count() && await begin.isVisible()) {
          await begin.click({ noWaitAfter: true });
        } else if (await page.locator('#take_quiz_link').count()) {
          await page.locator('#take_quiz_link').click({ noWaitAfter: true, timeout: 10000 });
        }
        await page.waitForTimeout(1200);
      }
      if (!(await page.locator('.question:visible').count())) throw Error(`Survey did not start: ${page.url()}`);
      for (let index = 0; index < 15; index++) {
        const q = page.locator('.question:visible').first();
        await q.waitFor({ state: 'visible', timeout: 30000 });
        const description = (await q.locator('.question_text').innerText()).trim();
        const choices = await q.locator('label.answer_row').allInnerTexts();
        const input = q.locator('textarea.question_input:visible, input.question_input[type="text"]:visible').first();
        if (!choices.length && !(await input.count())) {
          await q.locator('iframe.tox-edit-area__iframe').waitFor({ state: 'attached', timeout: 10000 }).catch(() => {});
        }
        let answer;
        if (choices.length) {
          const normalized = choices.map(x => x.trim());
          answer = normalized.find(x => /prefer not to answer/i.test(x));
          if (!answer && /(?:work|industry).*experience|experience.*(?:work|industry)/i.test(description)) answer = normalized.find(x => /0\s*[–-]\s*2/.test(x));
          if (!answer && /familiar.*cloud|cloud.*familiar/i.test(description)) answer = normalized.find(x => /not at all familiar/i.test(x));
          if (!answer && /mother language|native language/i.test(description)) answer = normalized.find(x => /other|not applicable|n\/a/i.test(x));
          if (!answer) throw Error(`No authorized survey choice for question ${index + 1}: ${description.slice(0, 140)}; choices: ${normalized.join(' | ')}`);
          await q.locator('label.answer_row').filter({ hasText: answer }).first().click();
        } else if (await input.count()) {
          answer = 'N/A';
          await input.fill(answer);
        } else if (await q.locator('iframe.tox-edit-area__iframe').count()) {
          answer = 'N/A';
          await q.frameLocator('iframe.tox-edit-area__iframe').locator('body').fill(answer);
        } else throw Error(`Unsupported survey question ${index + 1}: ${description.slice(0, 140)}`);
        console.log(JSON.stringify({ event: 'survey-answer', question: index + 1, prompt: description.slice(0, 100), answer }));
        const next = page.locator('button.next-question:visible');
        if (await next.count()) {
          const oldQuestionId = await q.getAttribute('id');
          await next.click({ noWaitAfter: true });
          await page.waitForFunction(old => {
            const visible = [...document.querySelectorAll('.question')].find(x => x.getClientRects().length);
            return visible && visible.id !== old;
          }, oldQuestionId, { timeout: 30000 });
        } else break;
      }
      if (await page.locator('button.next-question:visible').count()) throw Error('Survey still has unanswered questions');
      const submit = page.getByRole('button', { name: /Submit Quiz/i }).first();
      await submit.click({ noWaitAfter: true });
      await page.waitForTimeout(1500);
      const confirm = page.getByRole('button', { name: /Submit Quiz|Submit/i });
      if (await confirm.count() && await confirm.first().isVisible()) await confirm.first().click({ noWaitAfter: true });
      await page.waitForTimeout(1500);
      console.log(JSON.stringify({ event: 'survey-submitted', url: page.url() }));
    }
    data = await launchModule();
    for (const item of data.items.filter(x => x.requirement?.type === 'must_view' && !x.requirement.completed)) {
      await page.goto(item.html_url, { waitUntil: 'domcontentloaded', timeout: 60000 });
      await page.waitForTimeout(1000);
      console.log(JSON.stringify({ event: 'module-view', title: item.title, url: page.url() }));
    }
    data = await launchModule();
    const remaining = data.items.filter(x => x.requirement && !x.requirement.completed).map(x => x.title);
    console.log(JSON.stringify({ event: 'prerequisites', state: data.module.state, remaining }));
    if (data.module.state !== 'completed') throw Error(`Launch module incomplete: ${remaining.join(', ')}`);
  }
} finally {
  await closeBrowser(browser);
}
