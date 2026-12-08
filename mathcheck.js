/* 数学朗读语料自检：node mathcheck.js
 * 读取 _newmath.txt（存在时）或 main.js 里的 mathToSpeech，跑公式语料，
 * 检查残留（反斜杠/花括号/尖号/下划线）与命令英文泄漏，输出 数学朗读对照表.md。 */
const fs = require('fs');
const path = require('path');
const ROOT = __dirname;
const src = fs.readFileSync(path.join(ROOT, 'main.js'), 'utf8');

function slice(startMark, endMark, from = 0) {
  const a = src.indexOf(startMark, from);
  const b = src.indexOf(endMark, a + 1);
  if (a < 0 || b < 0) throw new Error('slice fail: ' + startMark + ' ' + a + ' ' + b);
  return src.slice(a, b);
}

let math = '';
if (fs.existsSync(path.join(ROOT, '_newmath.txt'))) {
  math = fs.readFileSync(path.join(ROOT, '_newmath.txt'), 'utf8');
} else {
  math = slice('function speechSymbols', '/** 把 Markdown 里的行内/独立公式替换成可朗读的读法。 */');
}
const strip = slice('function stripMathForSpeech', '/** Markdown → 适合气泡的纯文本');
const code = math + '\n' + strip + '\nreturn { mathToSpeech, stripMathForSpeech, speechSymbols };';
const { mathToSpeech, speechText: ignore, stripMathForSpeech } = new Function('cfg', code)({ speakMaxChars: 480, bubbleMaxChars: 240 });

const cases = [
  // 希腊字母
  '\\alpha + \\beta', '\\Delta U', '\\varepsilon > 0', '\\sigma^2', '\\mu \\pm \\sigma',
  '\\Omega(n)', '\\lambda_1', '\\theta \\in [0,1]', '\\varphi(x)', '\\Gamma(z)',
  // 关系/运算符
  'a \\leq b', 'a \\leqslant b', 'a \\neq b', 'a \\approx b', 'a \\equiv b', 'a \\propto b',
  'a \\ll b', 'a \\gg b', 'a \\perp b', 'a \\parallel b', '\\angle ABC', '\\triangle ABC',
  'a \\cong b', 'a \\sim b', 'a \\times b', 'a \\cdot b', 'a \\div b', 'a \\pm b',
  // 集合与逻辑
  'x \\in A', 'x \\notin A', 'A \\subseteq B', 'A \\subsetneq B', 'A \\cup B', 'A \\cap B',
  'A \\setminus B', '\\emptyset', '\\forall x \\in A', '\\exists y', '\\neg P', 'P \\wedge Q',
  'P \\vee Q', 'P \\oplus Q', 'A \\Rightarrow B', 'A \\Leftrightarrow B', 'A \\leftrightarrow B',
  'A \\vdash B', 'A \\models B', '\\because x', '\\therefore y',
  // 微积分
  '\\int_0^1 x dx', '\\int_{a}^{b} f(x) dx', '\\int x^2 dx', '\\iint_D f', '\\iiint_V f', '\\oint_C F',
  '\\sum_{i=1}^{n} x_i', '\\sum_{i=1}^n x_i', '\\prod_{k=1}^{n} k', '\\lim_{x \\to 0} \\frac{\\sin x}{x} = 1',
  '\\lim_{n\\to\\infty} a_n', '\\frac{dy}{dx}', '\\frac{\\partial f}{\\partial x}', '\\partial_t u',
  '\\nabla f', "f'(x)", '\\ddot{x}', '\\dot{x}', '\\sqrt{x+1}', '\\sqrt[3]{x}', 'x^{n+1}', 'a^{-1}',
  'e^{x}', '2^{10}',
  // 线性代数
  'A^T', 'A^{\\top}', 'A^{-1}', '\\det(A)', '\\dim V', '\\ker T', '\\rank A', '\\tr(A)', '\\|x\\|',
  '\\langle x, y \\rangle', '\\vec{v}', '\\hat{\\beta}', '\\bar{x}', '\\tilde{x}',
  '\\begin{pmatrix} a & b \\\\ c & d \\end{pmatrix}',
  '\\begin{vmatrix} a & b \\\\ c & d \\end{vmatrix}',
  '\\begin{bmatrix} 1 & 0 \\\\ 0 & 1 \\end{bmatrix}',
  // 概率统计
  'X \\sim N(\\mu, \\sigma^2)', '\\mathbb{E}[X]', '\\mathbb{P}(A \\mid B)', '\\operatorname{Var}(X)',
  '\\operatorname{Cov}(X,Y)', '\\binom{n}{k}', '\\hat{y}_i', 'x_{i,j}',
  '\\bar{x} \\pm z_{\\alpha/2} \\frac{s}{\\sqrt{n}}', 'P(A|B)',
  // 分段/多行/数组
  '\\begin{cases} x & x>0 \\\\ -x & x \\le 0 \\end{cases}',
  '\\begin{aligned} a &= b+c \\\\ d &= e \\end{aligned}',
  '\\begin{array}{cc} 1 & 2 \\\\ 3 & 4 \\end{array}',
  // 杂项
  '25\\%', '3^\\circ', '\\cdots', '\\ldots', '\\ell', '\\hbar', '100\\ \\mathrm{km/h}',
  '\\alpha \\to \\beta', 'f \\circ g', 'n!', '\\blacksquare', '\\square',
  // 直出 Unicode
  'α ≥ β', 'x ∈ A', '∑ x_i', 'ΔU = Q - W',
  // 长公式
  'x' + ' + y'.repeat(100),
];

const want = new Map([
  ['\\forall x \\in A', ['对任意', '属于']],
  ['\\int_0^1 x dx', ['从 0 到 1 积分']],
  ['\\int_{a}^{b} f(x) dx', ['从 a 到 b 积分']],
  ['\\sum_{i=1}^{n} x_i', ['从 i 等于 1 到 n 求和']],
  ['\\prod_{k=1}^{n} k', ['从 k 等于 1 到 n 连乘']],
  ['\\lim_{x \\to 0} \\frac{\\sin x}{x} = 1', ['极限', '趋近于', '除以']],
  ['\\frac{\\partial f}{\\partial x', ['f 对 x 的偏导']],
  ['\\begin{cases} x & x>0 \\\\ -x & x \\le 0 \\end{cases}', ['分情况', '当']],
  ['\\begin{pmatrix} a & b \\\\ c & d \\end{pmatrix}', ['2 行 2 列矩阵']],
  ['\\begin{vmatrix} a & b \\\\ c & d \\end{vmatrix}', ['行列式']],
  ['\\binom{n}{k}', ['n 选 k']],
  ['X \\sim N(\\mu, \\sigma^2)', ['服从']],
  ['\\hat{\\beta}', ['帽']],
  ['\\bar{x}', ['拔']],
  ['\\|x\\|', ['范数']],
  ['A^T', ['转置']],
  ['3^\\circ', ['度']],
  ['25\\%', ['%']],
  ['\\varepsilon > 0', ['伊普西龙']],
  ['\\Delta U', ['德尔塔']],
  ['\\frac{d}{dx}', ['对 x 求导']],
]);

const residueRe = /\\|\$|\{|\}|\^|_/;
const englishRe = /\b(alpha|beta|gamma|delta|epsilon|varepsilon|forall|exists|frac|sqrt|cdot|infty|partial|nabla|begin|end|left|right|mathbf|mathrm|matrix|cases|aligned)\b/i;

let bad = 0;
const rows = [];
for (const c of cases) {
  const out = mathToSpeech(c);
  const problems = [];
  if (residueRe.test(out)) problems.push('残留符号');
  if (englishRe.test(out)) problems.push('命令英文泄漏');
  const w = want.get(c);
  if (w) for (const sub of w) if (!out.includes(sub)) problems.push('缺少"' + sub + '"');
  if (problems.length) bad++;
  rows.push({ c, out, problems });
}

const lines = [];
lines.push('# 数学朗读自检报告\n');
lines.push('用例 ' + cases.length + '，失败 ' + bad + '\n');
for (const r of rows) {
  lines.push('## ' + r.c);
  lines.push('- 读作：' + r.out);
  if (r.problems.length) lines.push('- **问题**：' + r.problems.join('；'));
  lines.push('');
}
fs.writeFileSync(path.join(ROOT, '数学朗读对照表.md'), lines.join('\n'));

for (const r of rows) {
  if (r.problems.length) console.log('BAD  ' + JSON.stringify(r.c) + ' => ' + JSON.stringify(r.out) + '  [' + r.problems.join('; ') + ']');
}
console.log('bad=' + bad + '/' + cases.length);
