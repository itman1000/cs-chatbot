import { InvalidOriginal } from '../../supabase/functions/_shared/sections.ts';
import { base64 } from '../../supabase/functions/_shared/base64.ts';

export class OcrError extends Error {}

export function dataUrl(bytes: Uint8Array, mime: string) {
  return 'data:' + mime + ';base64,' + base64(bytes);
}

export async function transcribe(
  kind: 'pdf' | 'image',
  model: string,
  apiKey: string,
  instructions: string,
  content: Record<string, string>[],
): Promise<Record<string, unknown>> {
  const response = await fetch('https://api.openai.com/v1/responses', {
    method: 'POST',
    headers: { authorization: 'Bearer ' + apiKey, 'content-type': 'application/json' },
    body: JSON.stringify({
      model,
      store: false,
      max_output_tokens: 4096,
      text: { format: { type: 'json_object' } },
      input: [
        { role: 'developer', content: instructions },
        { role: 'user', content },
      ],
    }),
    signal: AbortSignal.timeout(45000),
  }).catch(() => {
    throw new OcrError(kind + '_ocr_unavailable');
  });
  if (!response.ok) {
    if (kind === 'image' && response.status === 400) {
      const failure = await response.json().catch(() => null);
      if (['invalid_image', 'image_parse_error', 'invalid_image_format'].includes(failure?.error?.code))
        throw new InvalidOriginal('invalid_image');
    }
    throw new OcrError(kind + '_ocr_unavailable');
  }
  try {
    const data = await response.json();
    if (data.status !== 'completed' || !Array.isArray(data.output))
      throw new OcrError(kind + '_ocr_incomplete');
    const text = data.output
      .filter(
        (m: { type: string; role?: string; phase?: string }) =>
          m.type === 'message' && m.role === 'assistant' && m.phase !== 'commentary',
      )
      .flatMap((m: { content: { type: string; text?: string }[] }) => m.content)
      .filter((part: { type: string }) => part.type === 'output_text')
      .map((part: { text: string }) => part.text)
      .join('');
    const result = JSON.parse(text);
    if (result && typeof result === 'object' && !Array.isArray(result)) return result;
  } catch (e) {
    if (e instanceof OcrError) throw e;
  }
  throw new OcrError('invalid_' + kind + '_ocr');
}
