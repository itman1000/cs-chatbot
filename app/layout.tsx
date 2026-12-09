import type { ReactNode } from 'react';
import './style.css';

export const metadata = {
  title: 'サポートチャット',
  description: '公開中の資料をもとに、お問い合わせにお答えします。',
};
export default function Layout({ children }: { children: ReactNode }) {
  return (
    <html lang="ja">
      <body>{children}</body>
    </html>
  );
}
