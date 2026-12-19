import { useState } from 'react';
import './style.css';

const menu = [
  { id: 'oat', name: '燕麦拿铁', english: 'Oat Latte', price: 26 },
  { id: 'iced', name: '冰美式', english: 'Iced Americano', price: 24 },
  { id: 'matcha', name: '抹茶拿铁', english: 'Matcha Latte', price: 28 },
];

const emptyOrder = () => menu.map(() => 0);

export default function App() {
  const [quantities, setQuantities] = useState(emptyOrder);
  const cups = quantities.reduce((sum, count) => sum + count, 0);
  const subtotal = menu.reduce((sum, item, index) => sum + item.price * (quantities[index] ?? 0), 0);
  const discount = subtotal >= 50 ? 5 : 0;

  function adjust(index: number, delta: number) {
    setQuantities(order => order.map((count, i) =>
      i === index ? Math.min(99, Math.max(0, count + delta)) : count
    ));
  }

  return (
    <main>
      <DrinkIllustrations />
      <header>
        <div>
          <h1 lang="en">Sunday Coffee</h1>
          <p className="subtitle">周末咖啡摊</p>
        </div>
        <div className="offer">满 50<br />减 5 元</div>
      </header>

      <section className="menu" aria-label="饮品菜单">
        {menu.map(({ id, name, english, price }, i) => (
          <article key={id}>
            <div className={`illustration ${id}`}>
              <svg viewBox="0 0 150 138" aria-hidden="true">
                <use href={`#sunda-${id}`} />
              </svg>
            </div>
            <p className="english" lang="en">{english}</p>
            <h2>{name} <span className="price">¥{price}</span></h2>
            <div className="stepper">
              <button type="button" aria-label={'减少' + name} disabled={!quantities[i]} onClick={() => adjust(i, -1)}>
                <svg viewBox="0 0 20 20" aria-hidden="true"><path d="M4 10h12" /></svg>
              </button>
              <output aria-label={name + '数量'}>{quantities[i]}</output>
              <button type="button" aria-label={'增加' + name} disabled={quantities[i] === 99} onClick={() => adjust(i, 1)}>
                <svg viewBox="0 0 20 20" aria-hidden="true"><path d="M4 10h12M10 4v12" /></svg>
              </button>
            </div>
          </article>
        ))}
      </section>

      <footer aria-label="点单小计">
        <div>
          <div className="cups">
            <svg viewBox="0 0 24 24" aria-hidden="true">
              <path d="M3 8h14v6a6 6 0 0 1-6 6H9a6 6 0 0 1-6-6Zm14 1h2a3 3 0 0 1 0 6h-2M7 2v2m6-2v2M2 22h17"/>
            </svg>
            <b>已选 {cups} 杯</b>
            <button type="button" className="reset" onClick={() => setQuantities(emptyOrder())} disabled={!cups}>清空</button>
          </div>
          <div className="breakdown">
            <span>原价 ¥{subtotal}</span>
            <span className={discount ? 'saved' : ''}>优惠 ¥{discount}</span>
          </div>
        </div>
        <div className="total">
          应付 <output aria-label="应付">¥{subtotal - discount}</output>
        </div>
      </footer>
    </main>
  );
}

function DrinkIllustrations() {
  return (
    <svg width="0" height="0" className="symbols" aria-hidden="true">
      <defs>
        <pattern id="sunda-dotprint" width="3.6" height="3.6" patternUnits="userSpaceOnUse" patternTransform="rotate(23)">
          <circle cx="1.7" cy="1.7" r=".76" fill="#462e20"/>
        </pattern>
        <pattern id="sunda-dotcream" width="3.2" height="3.2" patternUnits="userSpaceOnUse" patternTransform="rotate(25)">
          <circle cx="1.6" cy="1.6" r=".68" fill="#fff7d7"/>
        </pattern>
        <linearGradient id="sunda-coffeeamber" x1="0" x2=".27" y1="0" y2="1">
          <stop stopColor="#d8772b"/><stop offset=".3" stopColor="#9c461f"/><stop offset=".67" stopColor="#54281e"/><stop offset="1" stopColor="#351f1b"/>
        </linearGradient>
        <linearGradient id="sunda-greenmilk" x1=".2" x2=".5" y1="0" y2="1">
          <stop stopColor="#517842"/><stop offset=".45" stopColor="#90b64e"/><stop offset="1" stopColor="#d1d686"/>
        </linearGradient>
        <g id="sunda-icefacet" stroke="#ffddac" strokeWidth="1.6" strokeLinejoin="round">
          <path d="m1 6 10-6 17 4 1 16-12 7L2 22Z" fill="#ecaa5c"/>
          <path d="m1 6 15 4 1 17L2 22Z" fill="#a9592b"/>
          <path d="m16 10 12-6 1 16-12 7Z" fill="#cd7538"/>
          <path d="M6 6 12 3l9 2" strokeLinecap="round" fill="none" strokeWidth="2.6"/>
        </g>
      </defs>
      <symbol id="sunda-oat" viewBox="0 0 150 138">
        <g strokeLinecap="round" strokeLinejoin="round" stroke="#502e22" strokeWidth="2.6">
          <ellipse cx="76" cy="114" rx="61" ry="10" fill="url(#sunda-dotprint)" stroke="none" opacity=".5"/>
          <path d="M12 96c0 12 21 25 60 25 35 0 59-11 60-25Z" fill="#bc452b"/>
          <ellipse cx="72" cy="96" rx="60" ry="18.5" fill="#fb8050"/>
          <ellipse cx="72" cy="96" rx="51" ry="13.5" fill="#ffd6a1" strokeWidth="1.8"/>
          <ellipse cx="70" cy="98" rx="38" ry="9.5" fill="#7d3322" stroke="none"/>
          <path d="M23 103q12 7 32 8m33 0q20-2 30-8" fill="none" stroke="#ffefc4" strokeWidth="2.3"/>
          <path d="M103 48c37-12 43 11 30 27-9 10-23 11-35 12l2-13c10 1 20-1 24-8 5-9-6-12-20-5Z" fill="#eb5b34" fillRule="evenodd"/>
          <path d="M113 51c17-5 23 3 20 12" stroke="#ffca8c" fill="none" strokeWidth="2.9"/>
          <path d="M47 90v8c0 7 43 8 44-1v-7Z" fill="#b93a25"/>
          <path d="M25 45c1 14 2 47 36 52 32 4 48-14 50-51Z" fill="#f3673d"/>
          <path d="M72 96c19-8 26-22 27-42l11-6c-3 32-14 47-38 48Z" fill="#b53c26" stroke="none"/>
          <path d="M55 95Q82 88 88 58l15-3C101 78 88 103 55 95Z" fill="url(#sunda-dotprint)" stroke="none" opacity=".64"/>
          <path d="M32 53q2 20 13 27m3 3 4 2" stroke="#ffd09a" strokeWidth="4" fill="none"/>
          <ellipse cx="68" cy="45" rx="43" ry="18.5" fill="#fff3d8"/>
          <ellipse cx="68" cy="46" rx="37" ry="13.8" fill="#b96c37" stroke="#783922" strokeWidth="1.6"/>
          <path d="M37 47c5-15 56-17 62 0-10 12-53 12-62 0Z" fill="#d99252" stroke="none"/>
          <g fill="#fff5d9" stroke="none">
            <path d="M54 37q10-2 14 3 5-5 14-2-4 5-14 7-10-2-14-8Z"/>
            <path d="M46 40q10 5 21 7 9 2 21-6-3 9-20 9-17 0-22-10Z"/>
            <path d="M45 47q12 6 23 5 11 0 23-6-4 9-23 9-17 0-23-8Z"/>
          </g>
          <path d="M68 40q-2 11 1 17" stroke="#fff5d9" fill="none" strokeWidth="2.4"/>
          <path d="M52 23q-5-4 0-9m14 7c-8-8 7-10 1-17m12 18q-3-4 2-8" fill="none" stroke="#855544" strokeWidth="2.5"/>
        </g>
      </symbol>
      <symbol id="sunda-iced" viewBox="0 0 150 138">
        <g stroke="#472d23" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round">
          <ellipse cx="81" cy="121" rx="46" ry="7.6" fill="url(#sunda-dotprint)" stroke="none" opacity=".54"/>
          <path d="m39 27 7 87q1 9 30 9 28 0 29-9l6-87Z" fill="#e0f2f0"/>
          <path d="M48 104q26 9 54 0v10q-20 8-53 2Z" fill="#8cbac0" stroke="none"/>
          <path d="M43 35q32-7 64 0l-6 73c-1 8-50 8-51 0Z" fill="url(#sunda-coffeeamber)" strokeWidth="1.7"/>
          <path d="M43 37q32 15 64 0l-1 8q-17 10-31 3T44 48Z" fill="#e58d39" stroke="none"/>
          <path d="M91 48q7 22-9 62l18-3 6-65Z" fill="url(#sunda-dotprint)" opacity=".8" stroke="none"/>
          <path d="M51 62q-1 24 4 41 6 6 23 5-15-5-12-16Z" fill="#ae4b21" opacity=".58" stroke="none"/>
          <ellipse cx="75" cy="27" rx="36" ry="10" fill="#ebfcf9"/>
          <ellipse cx="75" cy="29" rx="32" ry="7.5" fill="#aa5126" strokeWidth="1.5"/>
          <use href="#sunda-icefacet" transform="translate(46 24) rotate(-17) scale(.96 .9)"/>
          <use href="#sunda-icefacet" transform="translate(74 9) rotate(16) scale(.91 1)"/>
          <use href="#sunda-icefacet" transform="translate(78 36) rotate(-11) scale(.94 .92)"/>
          <use href="#sunda-icefacet" transform="translate(55 41) rotate(13) scale(.94 .96)" opacity=".78"/>
          <use href="#sunda-icefacet" transform="translate(74 69) rotate(-17) scale(.7 .71)" opacity=".38"/>
          <path d="M39 27q2 10 36 10t36-10" stroke="#472d23" fill="none"/>
          <path d="m45 33 6 67m4-43 1 11m1 9 1 13m47-49-2 28m-3 16-1 14M53 115q15 5 34 2" stroke="#ffefd0" fill="none" strokeWidth="2.9"/>
          <path d="m78 19 5-4 8 2M48 26l6-5 6 1" stroke="#fff7e1" strokeWidth="3.3" fill="none"/>
          <g fill="#f8d89d" stroke="none">
            <circle cx="65" cy="73" r="1.5"/><circle cx="69" cy="79" r="1.1"/><circle cx="66" cy="85" r="1.8"/>
            <circle cx="92" cy="88" r="1.6"/><circle cx="89" cy="94" r=".9"/><circle cx="96" cy="59" r="1.3"/>
          </g>
          <path d="M124 23q0 10 8 11-8 1-8 10-1-9-9-10 8-1 9-11ZM26 61q0 6 6 8-6 1-6 8-1-7-6-8 5-2 6-8Z" fill="#fff9d6" strokeWidth="1.9"/>
        </g>
      </symbol>
      <symbol id="sunda-matcha" viewBox="0 0 150 138">
        <g stroke="#39432c" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round">
          <ellipse cx="74" cy="120" rx="50" ry="7.6" fill="url(#sunda-dotprint)" opacity=".46" stroke="none"/>
          <path d="m36 44 7 68c2 13 66 13 68 0l7-68Z" fill="#e5f2d5"/>
          <path d="M46 108q27 7 62-2l-1 7q-24 10-60 1Z" fill="#aac89c" stroke="none"/>
          <path d="m41 48 6 58c0 8 59 9 60 0l6-58Z" fill="#fff6d9" strokeWidth="1.6"/>
          <path d="m41 48 3 29c8-7 12 5 20 16 6 7 14-1 10-11-4-13 12-6 14 1 2 9 8 11 12 4q4-6 10-3l3-36Z" fill="url(#sunda-greenmilk)" stroke="none"/>
          <path d="M43 62c12 0 17 9 20 16s14 3 10-4c-2-5 8-8 16-1q10 9 14 5l7-3 2-23-70-1Z" fill="#759647" stroke="none"/>
          <path d="M42 52q9 12 36 12 21 0 34-8l1-8Z" fill="#426936" stroke="none"/>
          <path d="M95 58q7 31-15 52 16 1 26-5l6-51Z" fill="url(#sunda-dotprint)" stroke="none" opacity=".52"/>
          <path d="M47 77q5 2 8 7t7 7m18-7c4 10 10 15 18 10" stroke="#ceda96" strokeWidth="3.4" fill="none"/>
          <ellipse cx="77" cy="44" rx="41" ry="13" fill="#fff8de"/>
          <ellipse cx="77" cy="45" rx="36.6" ry="9.4" fill="#91b34e" stroke="#567338" strokeWidth="1.5"/>
          <ellipse cx="76" cy="46" rx="30.5" ry="6.8" fill="url(#sunda-dotcream)" stroke="none"/>
          <path d="M84 47 108 9c4-6 12-1 9 5L92 48q-4 2-8-1Z" fill="#d7954a"/>
          <path d="m109 13-19 30" fill="none" stroke="#ffe4a8" strokeWidth="2.4"/>
          <path d="M51 44q1-4 12-4m5 10q12 4 27-1m-20-8q5-1 8 1" fill="none" stroke="#f6f3c7" strokeWidth="2.2"/>
          <path d="m45 57 4 33m4-27 2 13m50-11-3 31m-39 19q14 3 28 0" stroke="#fffce9" fill="none" strokeWidth="3.2"/>
          <path d="M55 111C30 118 19 106 13 90q30-2 42 21Z" fill="#92b04b"/>
          <path d="M55 111c-4-13 0-24 17-33 4 17-2 28-17 33Z" fill="#608c42"/>
          <path d="M22 96q19 8 42 21m-10-5 13-25m-27 18-6-9m4 9-8 2m29-5 6-3" fill="none" strokeWidth="1.9"/>
          <path d="M15 93q12 20 35 18l-16-6Z" fill="url(#sunda-dotprint)" opacity=".55" stroke="none"/>
        </g>
      </symbol>
    </svg>
  );
}
