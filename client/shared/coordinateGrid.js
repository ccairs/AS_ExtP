(function (global) {
    'use strict';

    function parse(args) {
        if (!args || args.grid === undefined || args.grid === false) return null;
        if (args.grid !== true) return { error: 'grid 需为布尔值 true 或 false' };
        var size = args.gridSize === undefined ? 100 : args.gridSize;
        if (!Number.isSafeInteger(size) || size <= 0) return { error: 'gridSize 需为正整数（像素）' };
        return { size: size };
    }

    // 刻度对齐原图零点。按输出像素限制密度，避免低分辨率下密集线条遮住画面。
    function ticks(start, span, pixels, size, labelGap) {
        var scale = pixels / span;
        var step = size * Math.max(1, Math.ceil(8 / (scale * size)));
        var every = Math.max(1, Math.ceil(labelGap / (step * scale)));
        var marks = [];
        for (var i = Math.ceil(start / step); i * step < start + span; i++) {
            var p = Math.round((i * step - start) * scale);
            if (p >= pixels) break;
            marks.push({ pos: p, text: i % every === 0 ? String(i * step) : '' });
        }
        return marks;
    }

    // dst 是输出画布上的单帧区域，src 是对应的原图或原合成像素区间。
    function draw(ctx, dst, src, size, topInset) {
        if (![src.width, src.height, dst.width, dst.height, size].every(function (n) {
            return Number.isFinite(n) && n > 0;
        }) || !Number.isFinite(src.x) || !Number.isFinite(src.y)) throw new Error('坐标网格尺寸无效');
        var w = dst.width, h = dst.height, x = dst.x, y = dst.y;
        var firstRow = topInset || 0;
        // 两行起点各需至少 8px 字高和 2px 间距。
        if (w < 16 || h - firstRow < 20) return false;
        var font = Math.max(12, Math.min(24, Math.round(Math.max(w, h) / 140)));
        font = Math.min(font, Math.floor((h - firstRow) / 2.4));
        var pad = Math.max(2, Math.round(font / 5));
        ctx.save();
        try {
            ctx.beginPath();
            ctx.rect(x, y, w, h);
            ctx.clip();
            ctx.font = 'bold ' + font + 'px Consolas, monospace';
            ctx.textAlign = 'left';
            ctx.textBaseline = 'top';
            ctx.lineJoin = 'round';
            ctx.lineWidth = Math.max(2, font / 5);
            var textW = Math.ceil(ctx.measureText(String(Math.ceil(src.x + src.width))).width);
            var xs = ticks(src.x, src.width, w, size, textW + pad * 3);
            var ys = ticks(src.y, src.height, h, size, font + pad * 3);
            function line(offset, color) {
                ctx.fillStyle = color;
                xs.forEach(function (m) { ctx.fillRect(x + m.pos + offset, y, 1, h); });
                ys.forEach(function (m) { ctx.fillRect(x, y + m.pos + offset, w, 1); });
            }
            line(1, 'rgba(0,0,0,0.14)');
            line(0, 'rgba(255,232,180,0.27)');
            ctx.strokeStyle = 'rgba(0,0,0,0.92)';
            ctx.fillStyle = '#ffe3a1';
            function label(text, left, top) {
                var room = Math.max(1, w - left - pad);
                ctx.strokeText(text, x + left + pad, y + top + pad, room);
                ctx.fillText(text, x + left + pad, y + top + pad, room);
            }
            var hasX = false, hasY = false;
            var rowStep = font * 26;
            xs.forEach(function (m) {
                if (!m.text || m.pos + pad + ctx.measureText(m.text).width > w) return;
                for (var row = firstRow; row + font + pad <= h; row += rowStep) {
                    label(m.text, m.pos, row);
                    hasX = true;
                }
            });
            ys.forEach(function (m) {
                if (!m.text || m.pos < firstRow || m.pos + font + pad > h) return;
                var offset = (m.pos - firstRow) % rowStep;
                if (Math.min(offset, rowStep - offset) < font + pad) return;
                var width = ctx.measureText(m.text).width;
                for (var col = 0; col + width + pad <= w; col += font * 44) {
                    label(m.text, col, m.pos);
                    hasY = true;
                }
            });
            // 裁切区内没有完整刻度时，用带轴名的起点说明，避免把边界误认成网格线。
            if (!hasX) label('X=' + Math.round(src.x * 100) / 100, 0, firstRow);
            if (!hasY) label('Y=' + Math.round(src.y * 100) / 100, 0, firstRow + font + pad);
        } finally {
            ctx.restore();
        }
        return true;
    }

    global.AECoordinateGrid = { parse: parse, draw: draw };
})(window);
