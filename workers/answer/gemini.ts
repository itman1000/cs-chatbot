import { requestModel } from './model-calls.ts';
import { base64 } from '../../supabase/functions/_shared/base64.ts';
import { workbookSheets } from '../ingest/excel.ts';
import { conversation, type Generate } from './answer.ts';
import { answerInstructions, corpusText, ModelOutputError, parseAnswerJson } from './corpus.ts';
import { requestSignal } from '../../supabase/functions/_shared/deadline.ts';
import { ModelRequestError, readWorkbookOriginal, workbookInstructions, resolveWorkbookAnswer, type OriginalReader } from './workbooks.ts';

interface GeminiPart {
  text?: string;
  thought?: boolean;
  codeExecutionResult?: { outcome?: string };
}

const geminiWorkbookInstructions = [
  workbookInstructions,
  '添付のテキストファイルは、1行目が原本のファイル名、2行目がXLSX原本全体のBase64です。コード実行環境にある入力ファイルをPythonで開き、1行目の名前を資料のIDと対応させてください。',
  '2行目をファイルから直接 base64.b64decode し、io.BytesIO と openpyxl で原本を読みます。Base64をコードに書き写したり、出力したりしないでください。',
].join('\n');

export function gemini(apiKey: string, storage: OriginalReader): Generate {
  return async (model, input, startCall, deadline, ownership) => {
    const files = new Map<string, { sheets: string[] }>();
    const attachments = [];
    for (const source of input.sources) {
      if (!source.workbook) continue;
      const book = source.workbook;
      ownership?.throwIfAborted();
      const bytes = await readWorkbookOriginal(storage, input.bot, book, { deadline, signal: ownership });
      files.set(source.id, { sheets: await workbookSheets(bytes) });
      // Gemini code execution accepts text files but rejects the XLSX MIME type.
      // Identify the workbook inside the file as the sandbox can rename attachments.
      const name = book.importId + '.xlsx';
      attachments.push({ inlineData: { displayName: name + '.txt', mimeType: 'text/plain',
        data: btoa(name + '\n' + base64(bytes)) } });
    }
    const signal = requestSignal(files.size ? 100000 : 45000, deadline, ownership);
    return requestModel(startCall, 'google', model, 'https://generativelanguage.googleapis.com/v1beta/models/' + encodeURIComponent(model) + ':generateContent', {
      method: 'POST',
      headers: { 'x-goog-api-key': apiKey, 'content-type': 'application/json' },
      body: JSON.stringify({
        systemInstruction: { parts: [{ text: answerInstructions(input, files.size ? geminiWorkbookInstructions : undefined) }] },
        contents: [{ role: 'user', parts: [{ text: corpusText(input.sources, files) }, ...attachments, { text: conversation(input) }] }],
        ...(files.size ? { tools: [{ codeExecution: {} }] } : {}),
        generationConfig: { maxOutputTokens: 8192, ...(files.size ? {} : { responseMimeType: 'application/json' }) },
      }),
      signal,
    }, (response, data) => {
      if (!response.ok) {
        const overLimit = response.status === 400 && /input token count.*exceed|input.*too long|context length|context window/i.test(data?.error?.message ?? '');
        throw new ModelRequestError('google', response.status, overLimit ? 'context_length_exceeded' : undefined);
      }
      const candidate = data.candidates?.[0];
      if (data.promptFeedback?.blockReason || candidate?.finishReason === 'SAFETY') return { kind: 'insufficient' };
      if (candidate?.finishReason === 'MAX_TOKENS') throw new ModelOutputError('output_token_limit');
      if (candidate?.finishReason !== 'STOP' || !Array.isArray(candidate.content?.parts))
        throw new ModelOutputError('google_incomplete');
      const parts: GeminiPart[] = candidate.content.parts;
      const lastTool = parts.findLastIndex(part => part.codeExecutionResult !== undefined);
      const text = parts.slice(lastTool + 1).filter(part => !part.thought).map(part => part.text).join('');
      const parsed = parseAnswerJson(text);
      const ranTool = parts.some(part => part.codeExecutionResult?.outcome === 'OUTCOME_OK');
      return resolveWorkbookAnswer(parsed, input, files, ranTool);
    });
  };
}
