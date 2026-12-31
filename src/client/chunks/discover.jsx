/**
 * 发现页 chunk（0.97.0 拆包）：**带三份目录 JSON**（独立博客 / 健康度 / Newsletter，
 * 合计约 190 KB）。它们以前打进主包、首屏就要解析；现在只有点开「发现」才下载。
 */
export { Discover } from '../Discover.jsx';
