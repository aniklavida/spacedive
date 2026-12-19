import { drawMark } from './marks.mjs'
const layer = document.getElementById('inkLayer')
window.spacediveMarks.listen((mark) => drawMark(layer, mark))
