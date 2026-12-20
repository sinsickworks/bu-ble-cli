// Palette picker: plain JavaScript, no build step.
const swatches = document.getElementById('swatches');
const palette = document.getElementById('palette');
const codes = document.getElementById('codes');
const chosen = [];

const randomColor = () => {
    const hue = Math.floor(Math.random() * 360);
    const saturation = 45 + Math.floor(Math.random() * 40);
    const lightness = 40 + Math.floor(Math.random() * 30);
    return hslToHex(hue, saturation, lightness);
};

function hslToHex(h, s, l) {
    const a = (s / 100) * Math.min(l / 100, 1 - l / 100);
    const channel = (n) => {
        const k = (n + h / 30) % 12;
        const value = l / 100 - a * Math.max(-1, Math.min(k - 3, 9 - k, 1));
        return Math.round(value * 255).toString(16).padStart(2, '0');
    };
    return `#${channel(0)}${channel(8)}${channel(4)}`;
}

const swatch = (color, label, onClick) => {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'swatch';
    button.style.background = color;
    button.textContent = color;
    button.setAttribute('aria-label', `${label} ${color}`);
    button.addEventListener('click', onClick);
    return button;
};

const render = () => {
    palette.replaceChildren(...chosen.map((color, index) => {
        const item = document.createElement('li');
        item.append(swatch(color, 'Remove', () => {
            chosen.splice(index, 1);
            render();
        }));
        return item;
    }));
    codes.textContent = chosen.join('  ');
};

const shuffle = () => {
    swatches.replaceChildren(...Array.from({ length: 12 }, () => {
        const color = randomColor();
        return swatch(color, 'Add', () => {
            if (chosen.length < 5 && !chosen.includes(color)) chosen.push(color);
            render();
        });
    }));
};

document.getElementById('shuffle').addEventListener('click', shuffle);
document.getElementById('clear').addEventListener('click', () => {
    chosen.length = 0;
    render();
});
shuffle();
render();
