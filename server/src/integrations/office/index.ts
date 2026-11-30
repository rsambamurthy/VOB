/**
 * Word → PDF with LibreOffice (headless soffice, installed in the Docker image), through the Integrata server kit.
 * Optional: when it isn't installed (or OFFICE_CONVERTER=off) documents come out as Word only and toPdf answers null.
 */
export { toPdf, officeAvailable as pdfAvailable } from '@integrata/server-kit';
