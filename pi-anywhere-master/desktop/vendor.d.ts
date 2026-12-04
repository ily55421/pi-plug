declare module "qrcode-terminal/vendor/QRCode/index.js" {
  const QRCode: any;
  export default QRCode;
}

declare module "qrcode-terminal/vendor/QRCode/QRErrorCorrectLevel.js" {
  const QRErrorCorrectLevel: { L: number; M: number; Q: number; H: number };
  export default QRErrorCorrectLevel;
}
