import { appendFile } from 'node:fs/promises';

const item = (title, slug, date) => `<item>
  <title>${title}</title><link>https://fixture.invalid/${slug}</link><pubDate>${date}</pubDate>
  <description>Engineers are investigating the incident and will issue a further update. ${'Further details follow. '.repeat(30)}</description>
</item>`;
const date = new Date().toUTCString();
const story = 'Cloudflare dashboard outage hits EU customers';
const rss = '<rss><channel>' + [
  item(story, 'incident', date), item(story, 'old', 'Tue, 01 Jan 2019 00:00:00 GMT'),
  item('Celebrity smartphone roundup', 'disliked', date),
  item('Rust compiler ships faster incremental builds', 'repeat', date),
].join('') + '</channel></rss>';

globalThis.fetch = async (input, init = {}) => {
  const url = new URL(input);
  if (url.href === 'https://www.semafor.com/rss.xml') return new Response(rss);
  if (url.origin !== 'https://fixture.invalid') throw new Error(`Unexpected fixture host: ${url.host}`);
  switch (url.pathname) {
    case '/v1/brain/known': return Response.json({ known: [] });
    case '/v1/brain/taste': return Response.json({
      signals: [{ type: 'like', title: story }, { type: 'dislike', title: 'Celebrity smartphone roundup' }],
      recent: ['Rust compiler ships faster incremental builds'],
    });
    case '/v1/brain/ai': return Response.json({}, { status: 403 });
    case '/v1/extract': return Response.json({ text: '' });
    case '/incident': return new Response('', { status: 404 });
    case '/v1/brain/posts':
      await appendFile(process.env.BRAIN_CHECK_POSTS, init.body + '\n');
      return Response.json({ inserted: 0, duplicates: 1 });
    default: throw new Error(`Unexpected fixture request: ${url.pathname}`);
  }
};
