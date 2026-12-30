import java.io.File;
import javax.xml.XMLConstants;
import javax.xml.parsers.DocumentBuilderFactory;
import javax.xml.transform.OutputKeys;
import javax.xml.transform.TransformerFactory;
import javax.xml.transform.dom.DOMSource;
import javax.xml.transform.stream.StreamResult;
import org.w3c.dom.*;

/** Restricted single-overlay merger for the standalone Android build. Gradle uses its own merger. */
public final class MergeManifest {
    private static final String ANDROID = "http://schemas.android.com/apk/res/android";
    private static final String TOOLS = "http://schemas.android.com/tools";

    private static Element find(Element parent, Element sample) {
        for (Node n=parent.getFirstChild(); n!=null; n=n.getNextSibling()) {
            if (!(n instanceof Element)) continue;
            Element item=(Element)n;
            if (item.getTagName().equals(sample.getTagName()) &&
                    item.getAttributeNS(ANDROID,"name").equals(sample.getAttributeNS(ANDROID,"name"))) return item;
        }
        return null;
    }

    private static void apply(Element base, Element overlay) {
        Document doc=base.getOwnerDocument();
        NamedNodeMap attrs=overlay.getAttributes();
        for(int i=0;i<attrs.getLength();i++) {
            Attr a=(Attr)attrs.item(i);
            if (ANDROID.equals(a.getNamespaceURI())) base.setAttributeNS(ANDROID,a.getName(),a.getValue());
        }
        for(Node n=overlay.getFirstChild();n!=null;n=n.getNextSibling()) {
            if (!(n instanceof Element)) continue;
            Element item=(Element)n;
            Element old=find(base,item);
            String operation=item.getAttributeNS(TOOLS,"node");
            if ("application".equals(item.getTagName()) && old!=null && operation.isEmpty()) {
                apply(old,item);
                continue;
            }
            if (operation.equals("remove")) {
                if (old!=null) base.removeChild(old);
                continue;
            }
            if(!operation.isEmpty() && !operation.equals("replace"))
                throw new IllegalArgumentException("Unsupported tools:node " + operation);
            if(old!=null && operation.isEmpty() && !item.getTagName().startsWith("uses-"))
                throw new IllegalArgumentException("Use tools:node=replace on duplicate " + item.getTagName());
            Element copy=(Element)doc.importNode(item,true);
            copy.removeAttributeNS(TOOLS,"node");
            copy.removeAttributeNS(TOOLS,"replace");
            if(old!=null) base.replaceChild(copy,old);
            else if(base.getTagName().equals("manifest"))
                base.insertBefore(copy,base.getElementsByTagName("application").item(0));
            else base.appendChild(copy);
        }
    }

    public static void main(String[] args) throws Exception {
        DocumentBuilderFactory f=DocumentBuilderFactory.newInstance();
        f.setNamespaceAware(true);
        f.setFeature("http://apache.org/xml/features/disallow-doctype-decl",true);
        f.setAttribute(XMLConstants.ACCESS_EXTERNAL_DTD,"");
        f.setAttribute(XMLConstants.ACCESS_EXTERNAL_SCHEMA,"");
        Document doc=f.newDocumentBuilder().parse(new File(args[0]));
        Element root=doc.getDocumentElement();
        root.setAttribute("package","lan.nearcast");
        if(args.length==3) apply(root,f.newDocumentBuilder().parse(new File(args[2])).getDocumentElement());
        var writer=TransformerFactory.newInstance().newTransformer();
        writer.setOutputProperty(OutputKeys.ENCODING,"utf-8");
        writer.transform(new DOMSource(doc),new StreamResult(new File(args[1])));
    }
}
