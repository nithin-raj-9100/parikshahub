import 'dotenv/config';
import express from 'express';
import { createHash } from 'node:crypto';

const PORT = Number(process.env.PORT ?? 4104);
const SCANNING_URL = process.env.SCANNING_URL ?? 'http://localhost:3006';
const INTERNAL_TOKEN = process.env.INTERNAL_TOKEN ?? 'pariksha-demo-internal-token-change-me';
const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
  'base64'
);

const app = express();
app.use(express.json({ limit: '16mb' }));

function sha256(buffer: Buffer): string {
  return createHash('sha256').update(buffer).digest('hex');
}

function defaultAnswers(candidateId: string): Record<string, string> {
  const answers: Record<string, string> = {};
  for (let q = 1; q <= 150; q++) {
    const value = createHash('sha256').update(`${candidateId}:${q}`).digest()[0] % 4;
    answers[String(q)] = value === 0 ? 'B' : 'A';
  }
  return answers;
}

async function scanning(path: string, init: RequestInit = {}): Promise<Response> {
  const headers = new Headers(init.headers);
  headers.set('x-internal-token', INTERNAL_TOKEN);
  if (init.body && !headers.has('content-type')) headers.set('content-type', 'application/json');
  return fetch(`${SCANNING_URL}${path}`, { ...init, headers });
}

app.get('/health', (_req, res) => res.json({ status: 'ok', service: 'scanning-hub-sim' }));

app.post('/admin/upload-batch', async (req, res) => {
  const {
    examId,
    hubId = 'hub-01',
    centreId,
    shiftId,
    batchNo = `B-${Date.now()}`,
    candidates,
    faults = {},
  } = req.body ?? {};
  if (!examId || !centreId || !shiftId || !Array.isArray(candidates)) {
    res.status(400).json({ error: 'examId, centreId, shiftId and candidates are required' });
    return;
  }
  const corruptCount = Number(faults.corruptCount ?? 0);
  const unreadableCount = Number(faults.unreadableCount ?? 0);
  const sheets = candidates.map((candidate: {
    candidateId: string;
    sheetSerial?: string;
    answers?: Record<string, string>;
    readable?: boolean;
  }, index: number) => ({
    sheetSerial: candidate.sheetSerial ?? `${centreId}-${shiftId}-${candidate.candidateId.slice(-8)}`,
    candidateId: candidate.candidateId,
    sha256: sha256(index < corruptCount ? Buffer.from(`corrupt-${index}`) : PNG),
    readable: candidate.readable !== false && index >= unreadableCount,
    answers: candidate.answers ?? defaultAnswers(candidate.candidateId),
    corrupt: index < corruptCount,
  }));

  const create = await scanning('/api/v1/hubs/batches', {
    method: 'POST',
    body: JSON.stringify({
      hubId,
      examId,
      centreId,
      shiftId,
      batchNo,
      sheets: sheets.map(({ corrupt, ...sheet }) => sheet),
    }),
  });
  const created = (await create.json()) as { batchId: string; existing?: boolean };
  if (!create.ok) {
    res.status(create.status).json(created);
    return;
  }

  const breakAt = Number(faults.breakAtPercent ?? 100);
  const breakIndex = Math.floor((sheets.length * breakAt) / 100);
  let uploaded = 0;
  for (let i = 0; i < sheets.length; i++) {
    if (i >= breakIndex) break;
    const sheet = sheets[i];
    const body = sheet.corrupt ? Buffer.from(`corrupt-${i}`) : PNG;
    const response = await scanning(
      `/api/v1/hubs/batches/${created.batchId}/chunks/${encodeURIComponent(sheet.sheetSerial)}`,
      {
        method: 'PUT',
        headers: {
          'content-type': 'application/octet-stream',
          'x-content-sha256': sha256(body),
        },
        body,
      }
    );
    if (response.status === 200 || response.status === 422) uploaded += 1;
  }

  if (breakIndex < sheets.length) {
    res.json({ batchId: created.batchId, uploaded, broken: true, expected: sheets.length });
    return;
  }

  const complete = await scanning(`/api/v1/hubs/batches/${created.batchId}/complete`, {
    method: 'POST',
    body: JSON.stringify({}),
  });
  const completeBody = (await complete.json()) as Record<string, unknown>;

  if (faults.duplicateBatch) {
    const duplicateCreate = await scanning('/api/v1/hubs/batches', {
      method: 'POST',
      body: JSON.stringify({
        hubId,
        examId,
        centreId,
        shiftId,
        batchNo,
        sheets: sheets.map(({ corrupt, ...sheet }) => sheet),
      }),
    });
    const duplicate = (await duplicateCreate.json()) as { batchId: string; existing?: boolean };
    for (const sheet of sheets) {
      const body = sheet.corrupt ? Buffer.from(`corrupt-${sheets.indexOf(sheet)}`) : PNG;
      await scanning(
        `/api/v1/hubs/batches/${duplicate.batchId}/chunks/${encodeURIComponent(sheet.sheetSerial)}`,
        {
          method: 'PUT',
          headers: { 'content-type': 'application/octet-stream', 'x-content-sha256': sha256(body) },
          body,
        }
      );
    }
    const duplicateComplete = await scanning(`/api/v1/hubs/batches/${duplicate.batchId}/complete`, {
      method: 'POST',
      body: JSON.stringify({}),
    });
    res.json({
      batchId: created.batchId,
      uploaded,
      expected: sheets.length,
      duplicate: {
        batchId: duplicate.batchId,
        existing: duplicate.existing,
        complete: await duplicateComplete.json(),
      },
      complete: completeBody,
    });
    return;
  }

  res.json({ batchId: created.batchId, uploaded, expected: sheets.length, complete: completeBody });
});

app.listen(PORT, () => console.log(`scanning-hub-sim listening on ${PORT}`));
