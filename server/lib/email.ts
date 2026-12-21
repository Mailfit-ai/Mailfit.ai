// Email addresses as the sending tools accept them.

// One address, without spaces, commas, semicolons, angle brackets or quotes.
export const EMAIL_ADDRESS = /^[^\s@,;<>"]+@[^\s@,;<>"]+\.[^\s@,;<>"]+$/;

// "Name" <address> header (the name without the characters that would break the header).
export function fromHeader(name: string, email: string): string {
  const n = name.replace(/["<>\r\n]/g, "");
  return n ? `"${n}" <${email}>` : email;
}
