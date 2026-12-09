export const metadata = { title: 'ページが見つかりません | サポートチャット' };

export default function NotFound() {
  return (
    <main className="standalone not-found">
      <small>404</small>
      <h1>ページが見つかりません</h1>
      <p>URLに誤りがないか確認してください。</p>
      <a className="button-link" href="/">サポートチャットの利用案内へ</a>
    </main>
  );
}
